const express = require('express')
const authenticateToken = require('../../security/authenticateToken')
const User = require('../../models/user/user')
const Suggestion = require('../../models/gameSourceSuggestion')
const {GameError, text, sourceIdentity} = require('../../utils/gameInput')
const catalog = require('../../services/gameCatalog')
const {catalogTitleKeys} = require('../../services/companionCatalog')
const {workTracking} = require('../../services/companion')
const {publicText} = require('../../utils/readingTitle')
const router = express.Router()
const owner = req => req.user?.user?._id
const wrap = handler => async (req, res) => {
    try { await handler(req, res) } catch (error) {
        if (error.retryAfter) res.set('Retry-After', String(error.retryAfter))
        res.status(error.status ?? 500).json({message: error.status ? error.message : 'Unable to process game request', code: error.code ?? 'internal_error'})
    }
}
async function admin(req, res, next) {
    try {
        if (!await User.exists({_id: owner(req), role: 'ADMIN'})) return res.status(403).json({message: 'Administrator access required'})
        next()
    } catch { res.sendStatus(500) }
}
const pageNumber = value => Math.min(1000, Math.max(1, Number.parseInt(value, 10) || 1))

router.get('/sources/vndb/search', wrap(async (req, res) => {
    const search = text(req.query.search ?? '', 200, 'search')
    if (!search) return res.json({results: [], more: false})
    res.json(await catalog.searchVndb(search, pageNumber(req.query.page)))
}))
router.get('/games/search', wrap(async (req, res) => {
    const search = text(req.query.search ?? '', 200, 'search')
    const classification = req.query.classification
    if (classification && !['VN', 'AVN'].includes(classification)) throw new GameError('Invalid classification')
    const query = {mergedInto: {$exists: false}, kind: {$in: ['GAME', 'VN', 'AVN', null]}, provisionalOwner: null}
    if (classification) query.classifications = classification
    if (req.query.includeAdult !== 'true') query.adult = 'non-adult'
    if (search) query.title = {$regex: search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i'}
    const page = pageNumber(req.query.page)
    const games = await catalog.Entity.find(query).select('+packageCover').sort({updatedAt: -1, _id: 1}).skip((page - 1) * 20).limit(21).lean()
    const sources = await catalog.Source.find({entityId: {$in: games.slice(0, 20).map(g => g._id)}}).lean()
    const results = games.slice(0, 20).map(game => catalog.summarize(game, sources.filter(s => String(s.entityId) === String(game._id))))
    // Shared thread search expects an array; browse requests explicitly ask for a page.
    res.json(req.query.paginated === 'true' ? {results, more: games.length > 20} : results)
}))
router.post('/games/import', authenticateToken, wrap(async (req, res) => {
    await require('../../providers/budget').reserve(`GAME_WRITE:${owner(req)}`)
    const title = req.body.title === undefined ? undefined : publicText(req.body.title, 500)
    const {id,resolution} = await catalog.importGame(req.body.source, req.body.externalId ?? req.body.url, owner(req), {title})
    const binding = await workTracking(owner(req),String(id),{baseRevision:0,patch:{status:'planning'}},
        {game:true,keepExisting:true})
    res.status(201).json({...await catalog.gameDetail(id),resolution,binding})
}))
router.get('/games/:entityId', wrap(async (req, res) => res.json(await catalog.gameDetail(req.params.entityId))))
router.get('/games/:entityId/updates', wrap(async (req, res) => {
    const detail = await catalog.gameDetail(req.params.entityId)
    res.json(detail.sources.map(source => ({sourceRecordId: source.id, source: source.source, currentVersion: source.metadata.currentVersion ?? null, stale: source.stale, error: source.error, lastSuccessAt: source.lastSuccessAt})))
}))
router.post('/games/:entityId/refresh', authenticateToken, wrap(async (req, res) => {
    await catalog.requireGame(req.params.entityId)
    const sources = await catalog.Source.find({entityId: req.params.entityId})
    const jobs = (await Promise.all(sources.map(source => catalog.enqueueRefresh(source, true)))).filter(Boolean)
    res.status(202).json({jobs: jobs.map(j => ({sourceRecordId: j._id, state: j.state, nextAt: j.nextAt})), message: jobs.length ? 'Refresh queued. Reload shortly to see results.' : 'No refreshable source is configured.'})
}))
router.get('/games/:entityId/source-suggestions', authenticateToken, admin, wrap(async (req, res) => {
    const game = await catalog.requireGame(req.params.entityId)
    const manual = await Suggestion.find({entityId: game._id, state: 'pending'}).lean()
    if (game.workState !== 'details-under-review') return res.json(manual)
    const lookup = await catalog.Entity.findById(game._id).select('+vndbLookup').lean()
    const generated = []
    for (const candidate of lookup?.vndbLookup?.candidates ?? []) {
        const identity = sourceIdentity('VNDB',candidate.externalId)
        if (manual.some(row => row.source === 'VNDB' && row.externalId === candidate.externalId)) continue
        const existing = await catalog.Source.findOne({source:'VNDB', externalId:candidate.externalId}).select('entityId').lean()
        if (String(existing?.entityId) === String(game._id)) continue
        generated.push({_id:'lookup-'+candidate.externalId,...identity,...candidate,
            ...(existing && {otherGameId:String(existing.entityId)})})
    }
    res.json([...manual,...generated])
}))
router.post('/games/:entityId/source-suggestions', authenticateToken, wrap(async (req, res) => {
    await require('../../providers/budget').reserve(`GAME_WRITE:${owner(req)}`)
    await catalog.requireGame(req.params.entityId)
    const identity = sourceIdentity(req.body.source, req.body.externalId ?? req.body.url)
    const suggestion = await Suggestion.findOneAndUpdate({entityId: req.params.entityId, source: identity.source, externalId: identity.externalId, user: owner(req)}, {$setOnInsert: {url: identity.url, state: 'pending'}}, {upsert: true, new: true})
    res.status(201).json(suggestion)
}))
router.post('/games/:entityId/sources', authenticateToken, admin, wrap(async (req, res) => {
    const source = await catalog.attachSource(req.params.entityId, req.body.source, req.body.externalId ?? req.body.url, owner(req))
    await Suggestion.updateMany({entityId: req.params.entityId, source: source.source, externalId: source.externalId}, {$set: {state: 'accepted'}})
    res.status(201).json(await catalog.gameDetail(req.params.entityId))
}))
router.patch('/games/:entityId', authenticateToken, admin, wrap(async (req, res) => {
    const previous = await catalog.requireGame(req.params.entityId)
    const patch = {}
    if (req.body.classifications !== undefined) {
        if (!Array.isArray(req.body.classifications) || req.body.classifications.some(c => !['VN', 'AVN'].includes(c))) throw new GameError('Invalid classifications')
        patch.classifications = [...new Set(req.body.classifications)]
    }
    if (req.body.adult !== undefined) {
        if (!['adult', 'non-adult', 'unknown'].includes(req.body.adult)) throw new GameError('Invalid content classification')
        patch.adult = req.body.adult
    }
    for (const key of ['title', 'description']) if (req.body[key] !== undefined) patch[`overrides.${key}`] = text(req.body[key], key === 'title' ? 500 : 30000)
    if (patch['overrides.title']) patch.title = patch['overrides.title']
    if (patch.classifications?.includes('AVN')) patch.adult = 'adult'
    if (req.body.reviewComplete === true && previous.workState === 'details-under-review') {
        if (!(patch['overrides.title'] ?? previous.title)?.trim() || !(patch['overrides.description'] ?? previous.overrides?.description)?.trim()) {
            throw new GameError('Enter a title and description before marking the details complete.')
        }
        patch.workState = 'identified'
    }
    if ((patch.classifications ?? previous.classifications).includes('AVN') && patch.adult === 'non-adult') throw new GameError('An adult visual novel cannot be classified as non-adult')
    if (patch['overrides.title'] === '') {
        const sources = await catalog.Source.find({entityId: previous._id}).lean()
        const fallback = sources[0] ? `${sources[0].source} ${sources[0].externalId}` : previous.title
        patch.title = catalog.summarize({...previous, title: fallback, overrides: {...previous.overrides, title: ''}}, sources).title.userPreferred
    }
    if (patch.title) patch.titleKeys = catalogTitleKeys('GAME',patch.title,previous.aliases)
    if (Object.keys(patch).length) {
        await catalog.Entity.updateOne({_id: previous._id,mergedInto:null}, {$set: patch, $inc: {identityRevision: 1}}, {runValidators: true})
    }
    res.json(await catalog.gameDetail(req.params.entityId))
}))
module.exports = {router, wrap, owner}
