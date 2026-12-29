const express = require('express')
const cookieParser = require('cookie-parser')
const authenticateToken = require('../../security/authenticateToken')
const {refreshAccount} = require('../../security/authenticateUser')
const companionAccount = require('../../security/companionAccount')
const {readWebsiteRefreshToken} = require('../../utils/authCookies')
const Catalog = require('../../services/companionCatalog')
const ReadingCatalog = require('../../providers/readingCatalog')
const Enrichment = require('../../services/readingEnrichment')
const ReadingResolution = require('../../services/readingResolution')
const {isReadingChapter,readingResume} = require('../../utils/readingResumeInput')
const {inventoryRow} = require('../../utils/readingInventoryInput')
const {sourceKey:readingSourceKey, observation:readingObservation} = require('../../utils/readingBatchInput')
const {enrollmentRow} = require('../../utils/gameEnrollmentInput')
const {requireRevision} = require('../../services/savedWorkCapabilities')
const service = require('../../services/companion')
const f95Connection = require('../../services/f95Connection')
const desktopInventory = require('../../services/desktopInventory')
const installedGameMatches = require('../../services/installedGameMatches')
const gameCleanup = require('../../services/gameCleanup')
const {listInterests,saveInterests} = require('../../services/gameInterests')
const privateReading = require('../../services/privateReading')
const privateGames = require('../../services/privateGames')
const personalReview = require('../../services/personalReview')
const contract = require('../../../shared/companion/v1/openapi.json')
const savedWorkContract = require('../../../shared/companion/v1/saved-work.schema.json')
const {ApiError, invalid, shape, id, key, choice, string, revision, array, identity, tracking} = require('../../utils/companionInput')

const router = express.Router()
const wrap = handler => async (req, res, next) => {
    try { await handler(req, res, next) } catch (error) { next(error) }
}
const owner = req => String(req.account._id)
function ordinaryIdentity(body) {
    const media = identity(body)
    if (/^browser-(?:exact|inventory):/.test(media.localKey ?? '')) invalid('reserved reading identity')
    return media
}

router.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store')
    res.set('Referrer-Policy', 'no-referrer')
    next()
})
router.get('/openapi.json', (req, res) => res.json(contract))
router.get('/saved-work.schema.json', (req,res) => res.json(savedWorkContract))
router.get('/catalog/public/:id', wrap(async (req, res) => {
    const media = await Catalog.byId(null, id(req.params.id), null)
    if (!media) throw new ApiError(404, 'not_found', 'Media identity not found')
    res.json(await Catalog.serialize(media, null))
}))
const sendExport = async (res, accountId) => {
    const result = await service.exportAccount(String(accountId))
    res.attachment('omnilist-companion-v1.json').json(result)
}
router.get('/export', cookieParser(), wrap(async (req, res, next) => {
    // A normal website download uses the HttpOnly cookie. Keep the bearer contract for existing callers.
    if (req.get('Authorization')) return next()
    const origin = req.get('Sec-Fetch-Site')
    if (origin && !['same-origin', 'none'].includes(origin)) throw new ApiError(403, 'forbidden', 'Open Settings on the OmniList website to export')
    const user = await refreshAccount(readWebsiteRefreshToken(req))
    if (!user) throw new ApiError(401, 'unauthorized', 'Website sign-in required')
    await sendExport(res, user._id)
}))
router.use(authenticateToken.withCompanion, companionAccount, express.json({limit: '512kb'}))

router.post('/catalog/match', wrap(async (req, res) => res.json(await Catalog.match(owner(req), identity(req.body)))))
router.post('/catalog/reading-candidates', wrap(async (req, res) => {
    const {title: rawTitle} = shape(req.body, ['title'], 'reading catalog search')
    const title = string(rawTitle, 500, 'title')
    if (/\b(?:https?|ftp|file):|www\.|\bBearer\s|[\\/]{2}|\b(?:token|password|cookie)\s*=/i.test(title)) invalid('title')
    res.json(await Catalog.matchPublicReading(title))
}))
router.post('/catalog/reading-provider-candidates', wrap(async (req, res) => {
    const {title: rawTitle} = shape(req.body, ['title'], 'reading provider search')
    const title = string(rawTitle, 180, 'title')
    if (!/[\p{L}\p{N}]/u.test(title) ||
        /[\p{Cc}\p{Cf}<>\\]|\b(?:https?|ftp|file):|www\.|:\/\/|(?:[a-z0-9-]+\.)+[a-z]{2,24}\/|\b(?:token|password|cookie)\s*=/iu.test(title)) {
        invalid('public series title')
    }
    const providers = ['KITSU', 'MANGAUPDATES']
    res.json(await ReadingCatalog.lookupReadingProviders({title,providers}))
}))
router.get('/catalog/identities/:id', wrap(async (req, res) => {
    const media = await Catalog.byId(owner(req), id(req.params.id), null)
    if (!media) throw new ApiError(404, 'not_found', 'Media identity not found')
    res.json(await Catalog.serialize(media, null))
}))

function f95Action(action, desktopOnly=false) {
    return wrap(async (req, res) => {
        const device = req.companionSession
        if ((device || desktopOnly) && device?.clientId !== 'omnilist-desktop') {
            throw new ApiError(403,'insufficient_scope','An approved Desktop is required')
        }
        res.json(await action(owner(req),req.body))
    })
}
router.get('/f95-connection', f95Action(f95Connection.current))
router.put('/f95-connection', f95Action(f95Connection.link,true))
router.post('/f95-connection/check', f95Action(f95Connection.check,true))
router.delete('/f95-connection', f95Action(f95Connection.unlink))
router.post('/f95-browser/:action', wrap(require('../../services/f95Browser').handle))

function requireReadingBrowser(req) {
    const session = req.companionSession
    if (session?.clientId !== 'omnilist-browser') throw new ApiError(403, 'insufficient_scope', 'An active OmniList Browser session is required')
    return {id: session._id, sessionVersion: req.user.sessionVersion}
}

router.post('/installed-game-copies', wrap(async (req,res) => {
    requireRevision()
    if (req.companionSession?.clientId !== 'omnilist-desktop') {
        throw new ApiError(403,'insufficient_scope','An active Desktop session is required')
    }
    const device = {id:req.companionSession._id,sessionVersion:req.user.sessionVersion}
    res.json(await service.combineInstalledGames(owner(req),device,key(req.get('Idempotency-Key')),req.body))
}))
function requireDesktop(req) {
    requireRevision()
    if (req.companionSession?.clientId !== 'omnilist-desktop') {
        throw new ApiError(403,'insufficient_scope','An active Desktop session is required')
    }
}
router.get('/installed-game-enrichments', wrap(async (req,res) => {
    requireDesktop(req)
    res.json(await service.recentInstalledPages(owner(req),req.query.before === undefined ? undefined : id(req.query.before,'page cursor')))
}))
router.post('/installed-game-enrichments/undo', wrap(async (req,res) => {
    requireDesktop(req)
    const {receipt,trackingId,baseRevision} = shape(req.body,['receipt','trackingId','baseRevision'],'undo game enrichment')
    const device = {id:req.companionSession._id,sessionVersion:req.user.sessionVersion}
    res.json(await service.undoInstalledPage(owner(req),device,key(req.get('Idempotency-Key')),{
        receipt:key(receipt),trackingId:id(trackingId,'tracking ID'),baseRevision:revision(baseRevision),
    }))
}))
router.post('/installed-game-approvals', wrap(async (req,res) => {
    requireDesktop(req)
    res.json(await require('../../services/installationEvidence').record(owner(req),req.body))
}))
router.post('/installed-game-matches', wrap(async (req,res) => {
    requireRevision()
    if (req.companionSession?.clientId !== 'omnilist-desktop') {
        throw new ApiError(403,'insufficient_scope','An active Desktop session is required')
    }
    res.json(await installedGameMatches.read(owner(req),req.body))
}))
router.post('/game-thumbnails', wrap(async (req,res) => {
    requireRevision()
    if (req.companionSession?.clientId !== 'omnilist-desktop') {
        throw new ApiError(403,'insufficient_scope','An active Desktop session is required')
    }
    res.json(await require('../../services/gameThumbnails').read(owner(req),req.body))
}))
router.put('/desktop-inventory', wrap(async (req,res) => {
    requireRevision()
    if (req.companionSession?.clientId !== 'omnilist-desktop') {
        throw new ApiError(403,'insufficient_scope','An active Desktop session is required')
    }
    res.json(await desktopInventory.publish(owner(req),req.companionSession._id,req.user.sessionVersion,req.body))
}))
router.get('/desktop-inventory', wrap(async (req,res) => {
    requireRevision()
    const device = requireReadingBrowser(req)
    res.json(await desktopInventory.read(owner(req),device.sessionVersion))
}))
router.post('/game-cleanup-evidence', wrap(async (req,res) => {
    requireRevision()
    if (!['omnilist-browser','omnilist-desktop'].includes(req.companionSession?.clientId)) {
        throw new ApiError(403,'insufficient_scope','An active OmniList Browser or Desktop session is required')
    }
    res.json(await gameCleanup.read(owner(req),req.body,{desktop:req.companionSession.clientId === 'omnilist-desktop'}))
}))

router.post('/reading-inventory/resolve', wrap(async (req,res) => {
    const device=requireLocalEnrichment(req)
    res.json(await ReadingResolution.preview(owner(req),device,ReadingResolution.request(req.body)))
}))

router.post('/reading-inventory/readback', wrap(async (req,res) => {
    requireRevision()
    const device = requireReadingBrowser(req)
    const {items} = shape(req.body,['items'],'reading readback')
    const requested = array(items,50,value => {
        const row = shape(value,['trackingId','sourceKey'],'reading binding')
        return {trackingId:id(row.trackingId),sourceKey:readingSourceKey(row.sourceKey)}
    },'reading bindings')
    if (!requested.length || new Set(requested.map(row => row.sourceKey)).size !== requested.length) invalid('distinct reading bindings')
    res.json(await service.readReadingPage(owner(req),requested,device))
}))

router.get('/reading-inventory/:id', wrap(async (req,res) => {
    const trackingId = id(req.params.id)
    const device = requireReadingBrowser(req)
    const revised = req.query.savedWorkRevision === undefined ? false : choice(req.query.savedWorkRevision,['1'],'saved work revision')
    if (revised) requireRevision()
    if (revised) return res.json(await service.readReadingBinding(owner(req),trackingId,device))
    res.json({rows:await service.readInventory(owner(req),trackingId,device)})
}))
router.get('/reading-inventory/:id/sources/:sourceKey/observations', wrap(async (req,res) => {
    res.json(await service.readInventoryObservations(owner(req), id(req.params.id), requireReadingBrowser(req),
        readingSourceKey(req.params.sourceKey), req.query.after === undefined ? undefined : id(req.query.after, 'observation cursor')))
}))
router.post('/reading-inventory/:id/sources/:sourceKey/progress', wrap(async (req,res) => {
    requireRevision()
    const device = requireReadingBrowser(req)
    const {baseTrackingRevision,baseSourceRevision,observation} = shape(req.body,
        ['baseTrackingRevision','baseSourceRevision','observation'],'reading source progress')
    res.json(await service.writeReadingProgress(owner(req),key(req.get('Idempotency-Key')),{
        trackingId:id(req.params.id),sourceKey:readingSourceKey(req.params.sourceKey),
        baseTrackingRevision:revision(baseTrackingRevision),baseSourceRevision:revision(baseSourceRevision),
        observation:readingObservation(observation),
    },device))
}))
router.post('/reading-inventory', wrap(async (req,res) => {
    const device = requireReadingBrowser(req)
    const body = shape(req.body,['confirmed','rows'],'reading inventory import')
    if (body.confirmed !== true) invalid('explicit inventory confirmation')
    const rows = array(body.rows,50,inventoryRow,'inventory rows')
    if (!rows.length || new Set(rows.map(row => row.sourceKey)).size !== rows.length) invalid('distinct inventory rows')
    if (rows.some(row=>row.resolution)) requireLocalEnrichment(req)
    res.json(await service.saveInventory(owner(req),key(req.get('Idempotency-Key')),rows,device))
}))

function requireLocalEnrichment(req) {
    if (!Enrichment.available(req.socket.remoteAddress)) throw new ApiError(404, 'not_found', 'Reading enrichment is unavailable')
    return requireReadingBrowser(req)
}

router.get('/reading-enrichment', wrap(async (req,res) => {
    const device = requireLocalEnrichment(req)
    res.json(req.query.queue === '1' ? {available:true,ids:await service.listInventoryEnrichment(owner(req),device)} : {available:true})
}))
router.get('/reading-enrichment/:id', wrap(async (req,res) => {
    res.json(await service.readInventoryEnrichment(owner(req),id(req.params.id),requireLocalEnrichment(req)))
}))
router.post('/reading-enrichment/:id', wrap(async (req,res) => {
    const device = requireLocalEnrichment(req)
    const action = choice(req.body?.action, ['queue','lookup','stage','accept','reject','keep'], 'enrichment action')
    const operation = {action,id:id(req.params.id)}
    if (action === 'queue') {
        const {action:_, ...terms} = shape(req.body,['action','confirmed','title','aliases','kind'],'enrichment queue')
        operation.terms = Enrichment.consent(terms)
    } else if (action === 'stage') {
        const {action:_,baseRevision,targets,...terms} = shape(req.body,
            ['action','confirmed','title','aliases','kind','targets','baseRevision'],'staged enrichment')
        operation.terms = Enrichment.consent(terms)
        operation.baseRevision = revision(baseRevision)
        operation.targets = array(targets,Enrichment.maxChoices,value=>id(value),'catalog targets')
        if (operation.targets.length < 2 || new Set(operation.targets).size !== operation.targets.length) invalid('distinct catalog targets')
    } else if (action === 'lookup') shape(req.body,['action'],'enrichment lookup')
    else if (action === 'keep') {
        const body = shape(req.body,['action','baseRevision','reviewVersion','confirmed'],'keep current reading entry')
        if (body.confirmed !== true || typeof body.reviewVersion !== 'string' || !/^[a-f\d-]{36}$/.test(body.reviewVersion)) {
            invalid('explicit enrichment review')
        }
        operation.baseRevision = revision(body.baseRevision)
        operation.reviewVersion = body.reviewVersion
    }
    else {
        const body = shape(req.body,['action','confirmed','target','baseRevision','identityRevision','reviewVersion',
            ...(action === 'accept' ? ['targetRevision','keepAliases'] : [])],'enrichment review')
        if (body.confirmed !== true) invalid('explicit enrichment review')
        operation.target = id(body.target)
        operation.baseRevision = revision(body.baseRevision)
        operation.identityRevision = revision(body.identityRevision)
        if (typeof body.reviewVersion !== 'string' || !/^[a-f\d-]{36}$/.test(body.reviewVersion)) invalid('enrichment review revision')
        operation.reviewVersion = body.reviewVersion
        if (action === 'accept') {
            operation.targetRevision = revision(body.targetRevision)
            if (body.keepAliases !== undefined && typeof body.keepAliases !== 'boolean') invalid('keep aliases')
            operation.keepAliases = body.keepAliases === true
        }
    }
    res.json(await service.changeInventoryEnrichment(owner(req),key(req.get('Idempotency-Key')),operation,device))
}))

router.get('/reading-resume', wrap(async (req, res) => {
    requireReadingBrowser(req)
    res.json({reviewedSave:true})
}))
router.post('/reading-resume', wrap(async (req, res) => {
    const device = requireReadingBrowser(req)
    const body = shape(req.body, ['confirmed','mediaId','localId','title','kind','patch','resume'], 'reviewed reading save')
    if (body.confirmed !== true) invalid('explicit reading confirmation')
    const resume = readingResume(body.resume)
    const patch = tracking(shape(body.patch, ['status','completedChapter','resumeChapter'], 'reading progress'))
    if (patch.resumeChapter !== resume.chapter) invalid('resume chapter')
    if (patch.completedChapter != null && !isReadingChapter(patch.completedChapter)) invalid('completed chapter')
    const media = body.mediaId !== undefined
        ? {id:id(body.mediaId)}
        : identity({title:body.title,kind:body.kind,localKey:'browser-exact:'+key(body.localId)})
    if (media.id && (body.localId !== undefined || body.title !== undefined || body.kind !== undefined)) invalid('canonical reading save')
    res.json(await service.saveReviewedReading(owner(req),key(req.get('Idempotency-Key')),{media,patch,resume},device))
}))

router.get('/reading-resume/:id', wrap(async (req, res) => {
    const device = requireReadingBrowser(req)
    res.json(await service.readExactResume(owner(req), id(req.params.id), device))
}))
router.post('/reading-resume/:id', wrap(async (req, res) => {
    const device = requireReadingBrowser(req)
    const body = shape(req.body, ['confirmed','baseRevision','sourceRevision','resume'], 'reading resume operation')
    if (body.confirmed !== true) invalid('explicit resume confirmation')
    const operation = {id:id(req.params.id), baseRevision:revision(body.baseRevision),
        sourceRevision:revision(body.sourceRevision), resume:body.resume === null ? null : readingResume(body.resume)}
    res.json(await service.saveExactResume(owner(req),key(req.get('Idempotency-Key')),operation,device))
}))

router.get('/reading-shelf', wrap(async (req,res)=>{
    requireRevision()
    if(req.companionSession)throw new ApiError(403,'insufficient_scope','Open the Website to see all reading places.')
    const after = req.query.after === undefined ? undefined : id(req.query.after,'reading cursor')
    res.json(await privateReading.shelf(owner(req),after))
}))
router.get('/reading-links', wrap(async (req,res) => {
    requireRevision()
    if(req.companionSession)requireReadingBrowser(req)
    const after = req.query.after === undefined ? undefined : id(req.query.after,'private reading cursor')
    res.json(await privateReading.list(owner(req),after))
}))
router.post('/reading-links', wrap(async (req,res) => {
    requireRevision()
    const device = req.companionSession ? requireReadingBrowser(req) : null
    res.json(await privateReading.save(owner(req),device,key(req.get('Idempotency-Key')),req.body))
}))

const websiteOnly = req => {
    requireRevision()
    if(req.companionSession)throw new ApiError(403,'insufficient_scope','Open the Website to manage your library.')
}
router.post('/game-interests/manage', wrap(async (req,res)=>{
    websiteOnly(req)
    res.json(await privateGames.manage(owner(req),key(req.get('Idempotency-Key')),req.body))
}))
router.get('/personal-review',wrap(async(req,res)=>{
    websiteOnly(req)
    const after=req.query.after===undefined?undefined:id(req.query.after,'review cursor')
    res.json(await personalReview.list(owner(req),after))
}))
router.post('/personal-review',wrap(async(req,res)=>{
    websiteOnly(req)
    res.json(await personalReview.save(owner(req),key(req.get('Idempotency-Key')),req.body))
}))
router.post('/game-interests/enrich', wrap(async (req,res)=>{
    websiteOnly(req)
    res.json(await privateGames.enrich(owner(req),req.body))
}))
router.get('/game-interests/filters', wrap(async (req,res)=>{
    websiteOnly(req)
    res.json(await privateGames.filters(owner(req)))
}))
router.post('/game-interests/filters', wrap(async (req,res)=>{
    websiteOnly(req)
    res.json(await privateGames.changeFilters(owner(req),req.body))
}))
router.get('/game-interests', wrap(async (req,res) => {
    requireRevision()
    const after = req.query.after === undefined ? undefined : id(req.query.after,'interest cursor')
    res.json(await listInterests(owner(req),after,req.query.thread,req.query.limit))
}))
router.post('/game-interests', wrap(async (req,res) => {
    requireRevision()
    const device = requireReadingBrowser(req)
    const {confirmed,content,details,archiveById=true} = shape(req.body,['confirmed','content','details','archiveById'],'game interests')
    if (typeof archiveById!=='boolean') invalid('archive by F95 ID')
    if (confirmed !== true) invalid('explicit interest confirmation')
    res.json(await saveInterests(owner(req),device,key(req.get('Idempotency-Key')),content,details,archiveById))
}))

router.post('/imports', wrap(async (req, res) => {
    const requestKey = key(req.get('Idempotency-Key'))
    const body = shape(req.body, ['savedWorkRevision', 'existing', 'rows'], 'import')
    if (body.savedWorkRevision !== undefined) {
        choice(body.savedWorkRevision,[1],'saved work revision')
        requireRevision()
        const rows = array(body.rows,100,enrollmentRow,'game enrollment rows')
        if (!rows.length) invalid('game enrollment rows')
        if (rows.some(row => row.addF95Source || row.completeGamePage)) requireDesktop(req)
        const existing = choice(body.existing ?? 'skip',['skip','update'],'existing')
        const device = req.companionSession && {id:req.companionSession._id,sessionVersion:req.user.sessionVersion}
        return res.json(await service.importCanonicalGames(owner(req),requestKey,{rows,existing},device))
    }
    const rows = array(body.rows, 100, value => {
        const row = shape(value, ['media', 'baseRevision', 'patch'], 'import row')
        return {media: ordinaryIdentity(row.media), baseRevision: revision(row.baseRevision), patch: tracking(row.patch === undefined ? {} : row.patch)}
    }, 'import rows')
    if (!rows.length) invalid('import rows')
    const existing = choice(body.existing === undefined ? 'conflict' : body.existing, ['skip', 'conflict'], 'existing')
    res.json(await service.importRows(owner(req), requestKey, {rows, existing}))
}))
router.get('/tracking/:id/game-source-claims', wrap(async (req,res) => {
    requireRevision()
    res.json(await service.readGameSourceClaims(owner(req),id(req.params.id),
        req.query.after === undefined ? undefined : id(req.query.after,'claim cursor')))
}))

router.get('/tracking/:id/history', wrap(async (req,res) => {
    res.json(await service.readGameHistory(owner(req),id(req.params.id),
        req.query.after === undefined ? undefined : id(req.query.after,'history cursor')))
}))

router.post('/mutations', wrap(async (req, res) => {
    const requestKey = key(req.get('Idempotency-Key'))
    const type = choice(req.body?.type, ['tracking', 'collection', 'identity'], 'mutation type')
    const baseRevision = revision(req.body.baseRevision)
    let operation
    if (type === 'identity') {
        if (req.companionSession) throw new ApiError(403, 'insufficient_scope', 'Catalog edits require website authentication')
        shape(req.body, ['type', 'baseRevision', 'media'], 'identity mutation')
        operation = {type, baseRevision, media: ordinaryIdentity(req.body.media)}
    } else {
        const body = shape(req.body, ['type', 'id', 'baseRevision', 'patch', 'delete', ...(type === 'tracking' ? ['mediaId'] : [])], 'mutation')
        const resourceId = body.id === undefined && type === 'collection' ? undefined : id(body.id)
        if (body.delete !== undefined && (body.delete !== true || !resourceId || body.patch !== undefined || body.mediaId !== undefined)) invalid('delete')
        operation = {type, baseRevision, id: resourceId, delete: body.delete === true}
        if (type === 'tracking') {
            if (body.mediaId !== undefined) operation.mediaId = id(body.mediaId, 'mediaId')
            operation.patch = body.delete || (operation.mediaId && body.patch === undefined) ? {} : tracking(body.patch)
        }
        else {
            const patch = body.delete ? {} : shape(body.patch, ['name', 'mediaIds'], 'patch')
            if (patch.name !== undefined) operation.name = string(patch.name, 160, 'collection name')
            if (patch.mediaIds !== undefined) operation.mediaIds = array(patch.mediaIds, 500, value => id(value, 'mediaId'), 'mediaIds')
        }
    }
    res.json(await service.changeResource(owner(req), req.account.role, requestKey, operation))
}))

function queryInteger(value, fallback, max, field) {
    if (value === undefined) return fallback
    if (typeof value !== 'string' || !/^\d+$/.test(value) || Number(value) > max) invalid(field)
    return Number(value)
}

router.get('/sync', wrap(async (req, res) => {
    const after = queryInteger(req.query.after, 0, Number.MAX_SAFE_INTEGER, 'after')
    const limit = queryInteger(req.query.limit, 100, 200, 'limit')
    if (!limit) invalid('limit')
    const savedWorkRevision = req.query.savedWorkRevision === undefined ? undefined :
        choice(req.query.savedWorkRevision,['1'],'saved work revision')
    if (savedWorkRevision) requireRevision()
    const gameLinks = req.query.gameLinks === undefined ? undefined : choice(req.query.gameLinks,['1'],'game links')
    if (gameLinks && !savedWorkRevision) invalid('saved work revision')
    const page = await service.sync(owner(req), after, limit, savedWorkRevision, gameLinks)
    if (req.query.palette !== '1') return res.json(page)
    const {profilePalette} = await import('../../../shared/themeControls.mjs')
    res.json({...page, ownerId:owner(req), palette:profilePalette(req.account.userPreferences?.themes?.profileTheme)})
}))
router.get('/export', wrap(async (req, res) => {
    if (req.companionSession) throw new ApiError(403, 'insufficient_scope', 'Account export requires website authentication')
    await sendExport(res, owner(req))
}))

router.use((req, res) => res.status(404).json({code: 'not_found', message: 'Companion endpoint not found'}))
router.use((error, req, res, next) => {
    if (error instanceof ApiError) return res.status(error.status).json({code: error.code, message: error.message, details: error.details})
    if (error.type === 'entity.too.large') return res.status(413).json({code: 'body_too_large', message: 'Request body exceeds 512 KB'})
    if (error.type === 'entity.parse.failed') return res.status(400).json({code: 'invalid_request', message: 'Invalid JSON body'})
    console.error('Companion request failed:', error.name, error.code ?? '')
    res.status(500).json({code: 'internal_error', message: 'Unable to process companion request'})
})

module.exports = router
