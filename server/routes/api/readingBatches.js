const express = require('express')
const authenticateToken = require('../../security/authenticateToken')
const companionAccount = require('../../security/companionAccount')
const {createReadingBatchService} = require('../../services/readingBatch')
const {decide,persist,previewMatches} = require('../../services/readingBatchCatalog')
const {ApiError, id, invalid, key, revision, shape} = require('../../utils/companionInput')
const {request, sourceKey} = require('../../utils/readingBatchInput')
const {requireRevision} = require('../../services/savedWorkCapabilities')
const {browserReadingPage,browserDecisions,setFavorite} = require('../../services/browserReading')

const router = express.Router()
const batches = createReadingBatchService({decide, persist})
const owner = req => String(req.account._id)
const device = req => ({id:req.companionSession._id, sessionVersion:req.user.sessionVersion})

router.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store')
    res.set('Referrer-Policy', 'no-referrer')
    next()
}, authenticateToken.withCompanion, companionAccount, (req, res, next) => {
    if (req.companionSession?.clientId !== 'omnilist-browser') {
        throw new ApiError(403, 'insufficient_scope', 'An active OmniList Browser session is required')
    }
    next()
}, express.json({limit:'4mb', inflate:false}))

router.post('/', async (req, res) => {
    if (!req.is('application/json')) throw new ApiError(415, 'unsupported_format', 'Send a JSON reading batch.')
    const input = request(req.body)
    if (input.savedWorkRevision) requireRevision()
    const receipt = await batches.stage(owner(req), key(req.get('Idempotency-Key')), input)
    res.location(req.baseUrl + '/' + receipt.batchId).status(202).json(receipt)
})
router.post('/preview',async (req,res)=>{
    requireRevision()
    const input=request(req.body)
    if (!input.savedWorkRevision || input.expected || input.allowProviders || input.queueProviders || input.captures.length>50) invalid('reading preview')
    res.json(await previewMatches(owner(req),input.captures))
})
router.post('/favorite',async (req,res)=>{
    requireRevision()
    res.json(await setFavorite(owner(req),device(req),req.body))
})
router.get('/library', async (req, res) => {
    requireRevision()
    if (req.query.decisions !== undefined) {
        if (req.query.decisions !== '1' || req.query.account!==undefined) invalid('reading decisions')
        const after = req.query.after === undefined ? undefined : sourceKey(req.query.after)
        return res.json(await browserDecisions(owner(req), after))
    }
    const after = req.query.after === undefined ? undefined : id(req.query.after, 'reading library cursor')
    if (req.query.account!==undefined && req.query.account!=='1') invalid('account list')
    res.json(await browserReadingPage(owner(req), after,req.query.account==='1'))
})
router.get('/imports/:importId',async (req,res)=>{
    requireRevision()
    const {after='0'}=req.query
    if (typeof after!=='string'||!/^\d{1,6}$/.test(after)) invalid('import history cursor')
    res.json(await batches.history(owner(req),key(req.params.importId),Number(after),req.query.summary==='1'))
})
router.get('/:batchId', async (req, res) => {
    const {offset = '0'} = req.query
    if (typeof offset !== 'string' || !/^\d{1,4}$/.test(offset)) invalid('batch offset')
    res.json(await batches.status(owner(req), id(req.params.batchId), Number(offset)))
})
router.get('/conflicts/:conflictId', async (req,res) => {
    const [batch,source,...extra] = req.params.conflictId.split(':')
    if (extra.length) invalid('reading conflict')
    const row = await batches.readSource(owner(req),id(batch),sourceKey(source))
    if (row.outcome.state !== 'review') throw new ApiError(404,'not_found','No open conflict')
    res.json({conflictId:req.params.conflictId,...row})
})
router.post('/:batchId/process', async (req, res) => {
    if (req.body !== undefined) shape(req.body, [], 'reading batch process request')
    res.json(await batches.process(owner(req), device(req), id(req.params.batchId)))
})
router.get('/:batchId/sources/:sourceKey', async (req, res) => {
    res.json(await batches.readSource(owner(req), id(req.params.batchId), sourceKey(req.params.sourceKey)))
})
router.post('/:batchId/review', async (req, res) => {
    const body = shape(req.body, ['sourceKey','choiceId','mediaRevision','trackingRevision','baseEvidenceRevision','mediaId','reuseTrackingId'], 'reading batch review')
    const revisions = body.baseEvidenceRevision === undefined ? undefined : {
        ...(body.mediaRevision===undefined && body.trackingRevision===undefined ? {} : {
            mediaRevision:revision(body.mediaRevision),trackingRevision:revision(body.trackingRevision)}),
        baseEvidenceRevision:revision(body.baseEvidenceRevision),
    }
    const reviewedWork = body.mediaId === undefined ? undefined : id(body.mediaId)
    if (body.reuseTrackingId!==undefined) {
        if (!reviewedWork || !revisions) invalid('existing reading entry')
        revisions.reuseTrackingId=id(body.reuseTrackingId)
    }
    if (reviewedWork) requireRevision()
    res.json(await batches.review(owner(req), device(req), id(req.params.batchId), sourceKey(body.sourceKey), key(body.choiceId), revisions, reviewedWork))
})
router.use((req, res) => res.status(404).json({code:'not_found', message:'Reading batch endpoint not found'}))
router.use((error, req, res, next) => {
    if (error.code==='reading_queue_busy') res.set('Retry-After',String(error.details.retryAfter))
    if (error instanceof ApiError) return res.status(error.status).json({code:error.code, message:error.message, details:error.details})
    if (error.type === 'entity.too.large') return res.status(413).json({code:'body_too_large', message:'Request body exceeds 4 MiB.'})
    if (error.type === 'entity.parse.failed') return res.status(400).json({code:'invalid_request', message:'Invalid JSON body.'})
    if (error.type === 'encoding.unsupported') return res.status(415).json({code:'unsupported_format', message:'Send uncompressed JSON.'})
    console.error('Reading batch request failed:', error.name, error.code ?? '')
    res.status(500).json({code:'internal_error', message:'Unable to process reading batch.'})
})

module.exports = router
