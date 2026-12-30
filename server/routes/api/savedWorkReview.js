const express = require('express')
const {createHash} = require('node:crypto')
const mongoose = require('mongoose')
const User = require('../../models/user/user')
const Entity = require('../../models/catalogEntity')
const {Page} = require('../../models/pageArchive')
const {queue} = require('../../services/pageArchive')
const {savedProjection, detailReference} = require('../../services/savedWork')
const {canonicalEntityRef} = require('../../utils/entityRef')
const {comics} = require('../../utils/readingTitle')
const {configuredProviders} = require('../../services/readingBatchProviders')
const ReadingReview = require('../../models/readingMaintainerReview')
const Item = require('../../models/mediaListItem')
const Source = require('../../models/entitySource')
const {ReadingRecovery, Reference} = require('../../models/companion')
const Catalog = require('../../services/companionCatalog')
const {redirectGame} = require('../../services/gameDuplicates')
const {redirectCollections} = require('../../services/companion')
const authenticate = require('../../security/authenticateToken')
const {ApiError, gameKinds, id, revision, shape} = require('../../utils/companionInput')
const {gameEvidenceProjection,gamePageDetails,gamePagePatch,gameTitleExpression,gameWorkStateExpression,
    syntheticGameTitle} = require('../../services/gamePageDetails')
const {catalogTitleLimit, publicAliases, publicText, titleKey} = require('../../utils/readingTitle')

const router = express.Router()
const missing = () => new ApiError(404, 'not_found', 'Saved work review not found')
const conflict = (code, message) => new ApiError(409, code, message)
const mediaKinds = ['ANIME','MANGA','MANHWA','MANHUA','WEBCOMIC','BOOK','MOVIE','TV','GAME','VN','AVN']
const isGame = work => gameKinds.includes(work.kind)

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
    const media = await Catalog.serialize(work, session)
    if (work.mergedInto) media.mergedInto = String(work.mergedInto)
    if (comics.includes(work.kind)) {
        const [row] = await readingCoverage([work],session)
        return {...media,snapshot:work.snapshot ?? {},readingMetadata:row.readingMetadata}
    }
    if (!isGame(work)) return {...media,snapshot:work.snapshot ?? {}}
    const page = gamePageDetails(work,await Source.find({entityId:work._id}).session(session).lean())
    const result = {...media,adult:work.adult ?? 'unknown',missing:page.missing,description:page.description,
        snapshot:page.description ? {description:page.description} : {}}
    // Source refreshes can change the public comparison without advancing
    // identityRevision. Bind the decision to the actual fields the admin saw.
    const reviewHash = createHash('sha256').update(JSON.stringify(result)).digest('hex')
    return {...result,reviewHash}
}

router.get('/', async (req,res) => {
    const after = req.query.after === undefined ? null : id(req.query.after, 'cursor')
    // Legacy game flags can be stale in either direction. Use the same small,
    // indexed evidence projection as sync before applying the page limit.
    const game = {$in:['$kind',gameKinds]}
    const rows = await Entity.aggregate([
        {$match:{provisionalOwner:null,mergedInto:null,...(after && {_id:{$gt:new mongoose.Types.ObjectId(after)}}),
            $or:[{kind:{$in:gameKinds}},{kind:{$in:mediaKinds},workState:'details-under-review'}]}},
        {$sort:{_id:1}},
        {$lookup:{from:Source.collection.name,as:'providers',localField:'_id',foreignField:'entityId',pipeline:[
            {$sort:{source:1,externalId:1}},
            {$project:{provider:'$source',title:'$metadata.title',evidence:gameEvidenceProjection()}},
        ]}},
        {$match:{$expr:{$or:[{$not:[game]},{$eq:[gameWorkStateExpression('$$ROOT'),'details-under-review']}]}}},
        {$limit:31},
        {$project:{kind:1,identityRevision:1,title:{$cond:[game,gameTitleExpression('$$ROOT'),'$title']}}},
    ])
    const page = rows.slice(0,30).map(row => ({id:String(row._id), kind:row.kind, title:row.title, revision:row.identityRevision ?? 0}))
    res.json({rows:page, ...(rows.length > 30 && {next:page.at(-1).id})})
})

// Evaluate archived data on demand, including pages that have already
// passed identity review. Do not crawl providers or load any tracking rows.
async function readingCoverage(works,session=null) {
    const described = await Catalog.describeAll(works,session)
    const pages = await Page.find({mediaId:{$in:works.map(work=>work._id)}})
        .select('mediaId reference savedAt detail.description detail.coverImage detail.title')
        .sort({savedAt:-1}).session(session).lean()
    const enabled = configuredProviders()
    return works.map(work=>{
        const identity = described.get(String(work._id))
        const view = savedProjection(work,identity,detailReference(identity),pages)
        const providers = identity.externalRefs.filter(ref=>ref.provider === 'ANILIST' ||
            (['MANGAUPDATES','KITSU'].includes(ref.provider) && enabled.includes(ref.provider)))
        return {id:identity.id,title:identity.title,kind:identity.kind,workState:identity.workState,
            readingMetadata:view.readingMetadata,providers}
    })
}

router.get('/reading/coverage',async (req,res)=>{
    const after = req.query.after === undefined ? undefined : id(req.query.after,'cursor')
    const works = await Entity.find({kind:{$in:comics},mergedInto:null,provisionalOwner:null,
        ...(after && {_id:{$gt:after}})}).sort({_id:1}).limit(151)
        .select('kind title workState overrides snapshot.description snapshot.coverImage publication.editionDetails.description').lean()
    const batch = await readingCoverage(works.slice(0,150))
    const rows = batch.filter(row=>row.readingMetadata.missing.length)
    res.json({checked:batch.length,rows,...(works.length>150 && {next:batch.at(-1).id})})
})

// No user-provided URLs, titles or source IDs. Schedule only an already
// attached connector, with the normal worker rechecking ownership and budgets.
router.post('/reading/:id/repair',async (req,res)=>{
    const work = await Entity.findOne({_id:id(req.params.id),kind:{$in:comics},mergedInto:null,provisionalOwner:null}).lean()
    if (!work) throw missing()
    const [row] = await readingCoverage([work])
    if (!row.readingMetadata.missing.length || !row.providers.length) {
        throw conflict('no_repair','No missing details with a linked connector.')
    }
    let queued = 0
    for (const source of row.providers) {
        const ref = canonicalEntityRef(source)
        await queue(ref,work._id)
        // Preserve a scheduled retry and its backoff. Promote an artwork-only
        // job to a full refresh, but never trample a running lease.
        const result = await Page.updateOne({_id:ref.key,mediaId:work._id,
            $or:[{leaseUntil:null},{leaseUntil:{$lt:new Date()}}]},
            [{$set:{enrich:true,nextAttempt:{$ifNull:['$nextAttempt','$$NOW']},
                attempts:{$cond:[{$eq:[{$type:'$nextAttempt'},'date']},'$attempts',0]}}}])
        if (result.matchedCount) queued++
    }
    if (!queued) throw conflict('no_repair','Source unavailable or already being refreshed.')
    res.json({queued})
})

router.get('/:id', async (req,res) => {
    res.json(await details(await Entity.findById(id(req.params.id)).select('+workIntakeKey').lean(), null))
})

async function enrichGame(work,body,session) {
    if (body.title === undefined && body.synopsis === undefined && body.aliases === undefined) {
        throw new ApiError(400,'invalid_request','Enter a title, description or alias.')
    }
    const sources = await Source.find({entityId:work._id}).session(session).lean()
    const overrides = {...work.overrides}
    const synthetic = syntheticGameTitle(work)
    if (synthetic) delete overrides.title
    if (body.title !== undefined) overrides.title = publicText(body.title,catalogTitleLimit)
    if (body.synopsis !== undefined) {
        const text = typeof body.synopsis === 'string' ? body.synopsis.replace(/\s+/gu,' ') : body.synopsis
        overrides.description = publicText(text,4000)
    }
    const extraAliases = body.aliases === undefined ? [] :
        publicAliases(body.aliases,overrides.title || work.title).map(title=>({title,language:'und'}))
    const next = {...work,overrides,identityRevision:(work.identityRevision ?? 0)+1}
    const patch = gamePagePatch(next,sources,{extraAliases})
    patch.$set = {...patch.$set,overrides}
    patch.$inc = {identityRevision:1}
    const updated = await Entity.findOneAndUpdate({_id:work._id,mergedInto:null,provisionalOwner:null,
        identityRevision:work.identityRevision ?? null},patch,{session,new:true,runValidators:true}).select('+workIntakeKey').lean()
    if (!updated) throw conflict('revision_conflict','Read the current game before reviewing.')
    return details(updated,session)
}

async function merge(work, targetId, body, session) {
    if (body.compatibleProgress !== true) throw conflict('progress_review_required', 'Confirm that the two works use compatible progress units and editions.')
    const target = await Entity.findOne({_id:targetId, provisionalOwner:null, mergedInto:null})
        .select('+workIntakeKey +packageCover').session(session).lean()
    if (!target || target.kind !== work.kind || String(work._id) === targetId) {
        throw conflict('incompatible_work', 'Choose a different shared work of the same kind.')
    }
    if ((target.identityRevision ?? 0) !== revision(body.targetRevision)) throw conflict('revision_conflict', 'The target work changed.')
    if (isGame(work) && (work.adult ?? 'unknown') !== (target.adult ?? 'unknown')) {
        throw conflict('content_review_required','The games have different content classifications.')
    }
    if (isGame(work) && (body.reviewHash !== (await details(work,session)).reviewHash ||
        body.targetReviewHash !== (await details(target,session)).reviewHash)) {
        throw conflict('revision_conflict','The game details or sources changed. Compare both entries again.')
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
    if (isGame(work)) {
        await redirectGame(work,target,session)
    } else {
        await Item.updateMany(tracked(work._id), {$set:{catalogEntityId:target._id, mediaIdentityId:target._id}}, {session})
        await Source.updateMany({entityId:work._id}, {$set:{entityId:target._id}}, {session})
        await Entity.updateOne({_id:target._id}, {$inc:{identityRevision:1}}, {session})
    }
    await ReadingRecovery.updateMany({trackingId:{$in:rows.map(row => row._id)},mediaId:{$in:[null,work._id]}},
        {$set:{resolution:'identified',mediaId:target._id}}, {session})
    await Reference.updateMany({mediaId:work._id, owner:null}, {$set:{mediaId:target._id}}, {session})
    await Entity.updateOne({_id:work._id}, {$set:{mergedInto:target._id}, $inc:{identityRevision:1}}, {session})
    return details(await Entity.findById(work._id).session(session).lean(), session)
}

router.post('/:id', express.json({limit:'32kb'}), async (req,res) => {
    const mediaId = id(req.params.id)
    const body = req.body?.action === 'merge' ?
        shape(req.body, ['action','baseRevision','targetId','targetRevision','compatibleProgress','reviewHash','targetReviewHash'], 'merge review') :
        shape(req.body, ['action','baseRevision','title','aliases','synopsis'], 'enrichment review')
    const session = await mongoose.startSession()
    try {
        let result
        await session.withTransaction(async () => {
            const targetId = body.action === 'merge' ? id(body.targetId,'target work ID') : undefined
            const work = await Entity.findOne({_id:mediaId, provisionalOwner:null, kind:{$in:mediaKinds}})
                .select('+workIntakeKey +packageCover').session(session).lean()
            if (!work) throw missing()
            if (targetId && String(work.mergedInto) === targetId) {
                result = await details(work, session)
                return
            }
            if (work.mergedInto || (!isGame(work) && work.workState !== 'details-under-review') ||
                (work.identityRevision ?? 0) !== revision(body.baseRevision)) {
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
            if (isGame(work)) {
                result = await enrichGame(work,body,session)
                return
            }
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
