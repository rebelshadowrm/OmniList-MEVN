const express = require('express')
const User = require('../../models/user/user')
const Item = require('../../models/mediaListItem')
const {ReadingRecovery} = require('../../models/companion')
const Review = require('../../models/readingMaintainerReview')
const authenticate = require('../../security/authenticateToken')
const Catalog = require('../../services/companionCatalog')
const {runMaintainerReadingReview} = require('../../services/companion')
const {ApiError, choice, id, shape} = require('../../utils/companionInput')
const {sameTitle, serialComic} = require('../../utils/readingTitle')

const router = express.Router()
const states = ['pending', 'reviewed', 'linked', 'superseded']
const pageSize = 30
const missing = () => new ApiError(404, 'not_found', 'Reading review not found')
function view(row) {
    return {id:String(row._id), title:row.title, aliases:row.aliases, medium:row.medium, providers:row.providers,
        state:row.state, createdAt:row.createdAt, decidedAt:row.decidedAt,
        ...(row.canonicalId && {canonicalId:String(row.canonicalId)})}
}

router.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store')
    next()
}, authenticate, async (req, res, next) => {
    if (!await User.exists({_id:req.user.user._id, role:'ADMIN', status:{$in:['OK', null]}})) {
        throw new ApiError(403, 'forbidden', 'Administrator access required')
    }
    next()
})

router.get('/', async (req, res) => {
    const state = choice(req.query.state ?? 'pending', states, 'state')
    const after = req.query.after === undefined ? null : id(req.query.after, 'cursor')
    const rows = await Review.find({state, ...(after && {_id:{$gt:after}})}).sort('_id').limit(pageSize + 1).lean()
    const page = rows.slice(0, pageSize).map(view)
    res.json({rows:page, next:rows.length > pageSize ? page.at(-1).id : null})
})

router.get('/:id', async (req, res) => {
    const row = await Review.findById(id(req.params.id)).lean()
    if (!row) throw missing()
    res.json(view(row))
})

function alreadyDecided(row, state, targetId) {
    if (!row) throw missing()
    if (row.state === 'pending') return false
    if (row.state === state && (!targetId || String(row.canonicalId) === targetId)) return true
    throw new ApiError(409, 'review_already_resolved', 'This reading review has already been resolved')
}

async function linkReview(entry, targetId) {
    return runMaintainerReadingReview(String(entry.owner), async ({context, tracking, linkTracking}) => {
        const {owner, session} = context
        const row = await Review.findById(entry._id).session(session).lean()
        if (alreadyDecided(row, 'linked', targetId)) return row

        const trackingId = String(row.trackingId)
        const current = tracking.get(trackingId)
        const shared = current?.value.media.workState === 'details-under-review' && !current.value.media.provisional
        if (!(shared || current?.value.media.provisional) || current.value.media.id !== String(row.provisionalId)) {
            throw new ApiError(409, 'reading_changed', 'The private reading entry has changed')
        }
        const target = await Catalog.byId(null, targetId, session)
        if (!target || target.workState === 'details-under-review' || String(target._id) !== targetId || !serialComic(target, row.medium) ||
            ![row.title, ...row.aliases].some(title => sameTitle(target, title))) {
            throw new ApiError(409, 'incompatible_canonical', 'Choose an existing shared comic with a matching title or alias')
        }
        if ([...tracking.values()].some(entry => entry.value.media.id === targetId)) {
            throw new ApiError(409, 'duplicate_tracking', 'The reader already tracks that work. Both entries need to remain intact')
        }
        const item = await Item.findOne({_id:trackingId, user:owner}).select('+companionPrivate +privateExactResume').session(session).lean()
        if (!item || (!shared && !item.companionPrivate) || item.privateExactResume?.resume) {
            throw new ApiError(409, 'reading_requires_owner_review', 'Linking this entry requires the reader to review its privacy or saved edition-bound resume')
        }
        if (shared) {
            await Catalog.fenceSharedWork(row.provisionalId, session)
            await Catalog.fenceSharedWork(targetId, session)
            await ReadingRecovery.updateMany({owner,trackingId}, {$set:{resolution:'identified'}}, {session})
        }
        const updated = await Review.findOneAndUpdate({_id:row._id, state:'pending'},
            {$set:{state:'linked', canonicalId:targetId, decidedAt:new Date()}}, {new:true, session}).lean()
        if (!updated) throw new ApiError(409, 'review_already_resolved', 'This reading review has already been resolved')
        await linkTracking(context, {id:trackingId, mediaId:targetId, baseRevision:current.sequence, patch:{}}, current, tracking)
        return updated
    })
}

router.post('/:id', express.json({limit:'4kb'}), async (req, res) => {
    const reviewId = id(req.params.id)
    const action = choice(req.body?.action, ['review', 'link'], 'action')
    shape(req.body, action === 'review' ? ['action'] : ['action', 'canonicalId'], 'reading maintainer action')
    if (action === 'link') {
        const targetId = id(req.body.canonicalId, 'canonical ID')
        const row = await Review.findById(reviewId).lean()
        return res.json(view(alreadyDecided(row, 'linked', targetId) ? row : await linkReview(row, targetId)))
    }
    const updated = await Review.findOneAndUpdate({_id:reviewId, state:'pending'},
        {$set:{state:'reviewed', decidedAt:new Date()}}, {new:true}).lean()
    if (updated) return res.json(view(updated))
    const row = await Review.findById(reviewId).lean()
    if (alreadyDecided(row, 'reviewed')) return res.json(view(row))
    throw new ApiError(409, 'review_changed', 'Read the current review and retry')
})

router.use((error, req, res, next) => {
    if (error instanceof ApiError) return res.status(error.status).json({code:error.code, message:error.message})
    if (error.type === 'entity.too.large') return res.status(413).json({code:'body_too_large', message:'Request exceeds 4 KB'})
    if (error.type === 'entity.parse.failed') return res.status(400).json({code:'invalid_request', message:'Invalid JSON body'})
    console.error('Reading maintainer review failed:', error.name, error.code ?? '')
    res.status(500).json({code:'internal_error', message:'Unable to process reading review'})
})

module.exports = router
