const express = require('express')
const mongoose = require('mongoose')
const User = require('../../models/user/user')
const Entity = require('../../models/catalogEntity')
const ReadingReview = require('../../models/readingMaintainerReview')
const Item = require('../../models/mediaListItem')
const Source = require('../../models/entitySource')
const {ReadingRecovery, Reference} = require('../../models/companion')
const Catalog = require('../../services/companionCatalog')
const {redirectCollections} = require('../../services/companion')
const authenticate = require('../../security/authenticateToken')
const {ApiError, id, revision, shape} = require('../../utils/companionInput')
const {catalogTitleLimit, publicAliases, publicText, titleKey} = require('../../utils/readingTitle')

const router = express.Router()
const missing = () => new ApiError(404, 'not_found', 'Saved work review not found')
const conflict = (code, message) => new ApiError(409, code, message)
const editable = {workState:'details-under-review', provisionalOwner:null, mergedInto:null}
const mediaKinds = ['ANIME','MANGA','MANHWA','MANHUA','WEBCOMIC','BOOK','MOVIE','TV','GAME','VN','AVN']

router.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store')
    next()
}, authenticate, async (req, res, next) => {
    if (!await User.exists({_id:req.user.user._id, role:'ADMIN', status:{$in:['OK', null]}})) {
        throw new ApiError(403, 'forbidden', 'Administrator access required')
    }
    next()
})

async function details(work, session) {
    if (!work || work.provisionalOwner) throw missing()
    return {...await Catalog.serialize(work, session), snapshot:work.snapshot ?? {},
        ...(work.mergedInto && {mergedInto:String(work.mergedInto)})}
}

router.get('/', async (req,res) => {
    const after = req.query.after === undefined ? null : id(req.query.after, 'cursor')
    const rows = await Entity.find({...editable, kind:{$in:mediaKinds}, ...(after && {_id:{$gt:after}})})
        .select('kind title workState identityRevision').sort('_id').limit(31).lean()
    const page = rows.slice(0,30).map(row => ({id:String(row._id), kind:row.kind, title:row.title, revision:row.identityRevision}))
    res.json({rows:page, ...(rows.length > 30 && {next:page.at(-1).id})})
})

router.get('/:id', async (req,res) => {
    res.json(await details(await Entity.findById(id(req.params.id)).lean(), null))
})

async function merge(work, targetId, body, session) {
    if (body.compatibleProgress !== true) throw conflict('progress_review_required', 'Confirm that the two works use compatible progress units and editions.')
    const target = await Entity.findOne({_id:targetId, provisionalOwner:null, mergedInto:null}).session(session).lean()
    if (!target || target.kind !== work.kind || String(work._id) === targetId) {
        throw conflict('incompatible_work', 'Choose a different shared work of the same kind.')
    }
    if ((target.identityRevision ?? 0) !== revision(body.targetRevision)) throw conflict('revision_conflict', 'The target work changed.')
    if (['GAME','VN','AVN'].includes(work.kind) && work.adult !== target.adult) {
        throw conflict('content_review_required','The games have different content classifications.')
    }
    const oldFormat = work.snapshot?.format ?? work.publication?.format
    const newFormat = target.snapshot?.format ?? target.publication?.format
    if (oldFormat && newFormat && titleKey(oldFormat) !== titleKey(newFormat)) {
        throw conflict('incompatible_work', 'The recorded formats differ.')
    }
    await Catalog.fenceSharedWork(target._id, session)
    const tracked = id => ({$or:[{catalogEntityId:id}, {mediaIdentityId:id}]})
    const collisions = await Item.aggregate([
        {$match:{$or:[...tracked(work._id).$or,...tracked(target._id).$or]}},
        {$group:{_id:'$user', total:{$sum:1}}},
        {$match:{total:{$gt:1}}},
        {$limit:1},
    ]).session(session)
    if (collisions.length) throw conflict('personal_reconciliation_required', 'An owner tracks both records. Keep both entries until the owner reconciles them.')
    if (await Item.exists({...tracked(work._id), 'privateExactResume.resume':{$exists:true}}).session(session)) {
        throw conflict('edition_bound_resume', 'An edition-bound resume requires explicit owner confirmation.')
    }
    const rows = await Item.find(tracked(work._id)).select('_id').limit(5001).session(session).lean()
    if (rows.length > 5000) throw conflict('merge_requires_batch','Too many tracking rows for one review transaction.')
    await redirectCollections(work._id,target._id,session)
    await Item.updateMany(tracked(work._id), {$set:{catalogEntityId:target._id, mediaIdentityId:target._id}}, {session})
    await ReadingRecovery.updateMany({trackingId:{$in:rows.map(row => row._id)},mediaId:{$in:[null,work._id]}},
        {$set:{resolution:'identified',mediaId:target._id}}, {session})
    await Reference.updateMany({mediaId:work._id, owner:null}, {$set:{mediaId:target._id}}, {session})
    await Source.updateMany({entityId:work._id}, {$set:{entityId:target._id}}, {session})
    await Entity.updateOne({_id:target._id}, {$inc:{identityRevision:1}}, {session})
    await Entity.updateOne({_id:work._id}, {$set:{mergedInto:target._id}, $inc:{identityRevision:1}}, {session})
    return details(await Entity.findById(work._id).session(session).lean(), session)
}

router.post('/:id', express.json({limit:'32kb'}), async (req,res) => {
    const mediaId = id(req.params.id)
    const body = req.body?.action === 'merge' ?
        shape(req.body, ['action','baseRevision','targetId','targetRevision','compatibleProgress'], 'merge review') :
        shape(req.body, ['action','baseRevision','title','aliases','synopsis'], 'enrichment review')
    const session = await mongoose.startSession()
    try {
        let result
        await session.withTransaction(async () => {
            const targetId = body.action === 'merge' ? id(body.targetId,'target work ID') : undefined
            const work = await Entity.findOne({_id:mediaId, provisionalOwner:null, kind:{$in:mediaKinds}}).session(session).lean()
            if (!work) throw missing()
            if (targetId && String(work.mergedInto) === targetId) {
                result = await details(work, session)
                return
            }
            if (work.mergedInto || work.workState !== 'details-under-review' || work.identityRevision !== revision(body.baseRevision)) {
                throw conflict('revision_conflict', 'Read the current work before reviewing.')
            }
            await Catalog.fenceSharedWork(work._id, session)
            await ReadingReview.updateMany({provisionalId:work._id,state:'pending'},
                {$set:{state:'superseded'}},{session})
            if (targetId) {
                result = await merge(work,targetId,body,session)
                return
            }
            if (body.action !== 'enrich') throw new ApiError(400,'invalid_request','Choose enrich or merge.')
            const title = body.title === undefined ? work.title : publicText(body.title, catalogTitleLimit)
            const aliases = body.aliases === undefined ? work.aliases ?? [] :
                publicAliases(body.aliases, title).map(title => ({title,language:'und'}))
            const description = publicText(body.synopsis, 4000)
            const titleKeys = Catalog.catalogTitleKeys(work.kind, title, aliases)
            await Entity.updateOne({_id:mediaId}, {$set:{title, aliases, titleKeys,
                'snapshot.description':description, workState:'identified'},
            $inc:{identityRevision:1}}, {session})
            const trackingIds = await Item.distinct('_id',{catalogEntityId:mediaId}).session(session)
            await ReadingRecovery.updateMany({trackingId:{$in:trackingIds}},{$set:{resolution:'identified'}},{session})
            result = await details(await Entity.findById(mediaId).session(session).lean(), session)
        }, {readConcern:{level:'snapshot'}, writeConcern:{w:'majority'}})
        res.json(result)
    } finally {
        await session.endSession()
    }
})

router.use((error, req, res, next) => {
    if (error.code === 11000) return res.status(409).json({code:'personal_reconciliation_required', message:'A tracking or provider identity changed during review.'})
    if (!error.status) return next(error)
    res.status(error.status).json({code:error.code, message:error.message})
})

module.exports = router
