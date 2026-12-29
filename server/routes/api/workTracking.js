const express = require('express')
const authenticate = require('../../security/authenticateToken')
const {workTracking,runMaintainerReadingReview,writeReadingProgress} = require('../../services/companion')
const places = require('../../services/readingPlaces')
const Item = require('../../models/mediaListItem')
const {createReadingBatchService} = require('../../services/readingBatch')
const {persist} = require('../../services/readingBatchCatalog')
const {requireRevision} = require('../../services/savedWorkCapabilities')
const {sourceKey} = require('../../utils/readingBatchInput')
const Batch = require('../../models/readingBatch')
const {review} = createReadingBatchService({
    persist:args => persist(args,apply => runMaintainerReadingReview(args.owner,apply)),
})
const {ReadingRecovery} = require('../../models/companion')
const {id, key, revision, shape, tracking} = require('../../utils/companionInput')

const router = express.Router()
router.use((req,res,next) => {
    res.set('Cache-Control','private, no-store')
    next()
},authenticate)

router.get('/:id', async (req,res) => {
    const owner = req.user.user._id
    const binding = await workTracking(owner,id(req.params.id))
    if (req.query.summary === '1') return res.json({ownerId:String(owner),binding})
    const item = binding && await Item.findOne({user:owner,_id:binding.trackingId}).select('_id +companion').lean()
    const sources = item ? await ReadingRecovery.find({owner,trackingId:binding.trackingId,
        $or:[{mediaId:binding.mediaId},{mediaId:null}]})
        .sort({'capture.progress.observedAt':-1,_id:-1}).select(places.fields).lean() : []
    const resume = item && places.currentPlace(item,sources)
    const pending = binding?.workState === 'details-under-review' &&
        sources.find(row=>places.readerSource(row) && row.resolution==='ambiguous' && row.reviewBatchId)
    let editionReview
    if (pending) {
        const batch = await Batch.findOne({_id:pending.reviewBatchId,owner,savedWorkRevision:1},
            {rows:{$elemMatch:{'capture.sourceKey':pending.sourceKey}}}).lean()
        const outcome = batch?.rows[0]?.outcome
        if (outcome?.state === 'review' && outcome.mediaId === binding.mediaId &&
            outcome.trackingId === binding.trackingId && outcome.saved.mediaRevision === binding.mediaRevision) {
            editionReview = {batchId:String(batch._id),sourceKey:pending.sourceKey,reason:outcome.reason,
                evidenceRevision:outcome.evidenceRevision,choices:outcome.choicesComplete ? outcome.choices : []}
        }
    }
    res.json({binding, ...(editionReview && {editionReview}), ...(resume && {resume}),
        ...(req.query.ownerProof === '1' && {ownerId:String(owner),hasReadingSources:sources.some(places.readerSource)})})
})

router.get('/:id/positions', async (req,res) => {
    requireRevision()
    const owner = req.user.user._id
    const after = req.query.after === undefined ? undefined : id(req.query.after,'observation cursor')
    res.json(await places.positions(owner,await workTracking(owner,id(req.params.id)),after))
})

router.post('/:id/resume', express.json({limit:'4kb'}), async (req,res) => {
    requireRevision()
    const body = shape(req.body,['trackingId','baseTrackingRevision','baseSourceRevision','sourceKey','eventKey'],'resume choice')
    res.json(await writeReadingProgress(req.user.user._id,key(req.get('Idempotency-Key')),{
        mediaId:id(req.params.id),trackingId:id(body.trackingId),sourceKey:sourceKey(body.sourceKey),
        eventKey:sourceKey(body.eventKey),baseTrackingRevision:revision(body.baseTrackingRevision),
        baseSourceRevision:revision(body.baseSourceRevision),
    }))
})

router.post('/:id/review', express.json({limit:'4kb'}), async (req,res) => {
    requireRevision()
    const body = shape(req.body,['batchId','sourceKey','choiceId','mediaRevision','trackingRevision','baseEvidenceRevision'],'edition choice')
    const outcome = await review(req.user.user._id,null,id(body.batchId),sourceKey(body.sourceKey),key(body.choiceId),{
        mediaRevision:revision(body.mediaRevision),trackingRevision:revision(body.trackingRevision),
        baseEvidenceRevision:revision(body.baseEvidenceRevision),
    },id(req.params.id))
    res.json({binding:outcome.saved})
})

router.delete('/:id', express.json({limit:'1kb'}), async (req,res) => {
    const body = shape(req.body,['baseRevision'],'remove list entry')
    await workTracking(req.user.user._id,id(req.params.id),{delete:true,baseRevision:revision(body.baseRevision)})
    res.sendStatus(204)
})

router.put('/:id', express.json({limit:'16kb'}), async (req,res) => {
    const body = shape(req.body,['baseRevision','patch'],'work tracking edit')
    const patch = tracking(shape(body.patch,['status','rating','progress','completedChapter','resumeChapter'],'work tracking patch'))
    res.json({binding:await workTracking(req.user.user._id, id(req.params.id), {baseRevision:revision(body.baseRevision), patch})})
})

router.use((error, req, res, next) => {
    if (!error.status) return next(error)
    res.status(error.status).json({code:error.code, message:error.message})
})

module.exports = router
