const express = require('express')
const authenticateToken = require('../../security/authenticateToken')
const User = require('../../models/user/user')
const Suggestion = require('../../models/gameSourceSuggestion')
const {GameError, text, sourceIdentity} = require('../../utils/gameInput')
const catalog = require('../../services/gameCatalog')
const {browseOptions,browseGames} = require('../../services/gameBrowse')
const {gamePageDetails,gamePagePatch,gameEvidenceProjection} = require('../../services/gamePageDetails')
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
    if (req.query.browse === 'true') {
        const includeAdult = req.query.includeAdult === 'true'
        const data = await catalog.browseVndb(search,pageNumber(req.query.page),includeAdult,browseOptions(req.query))
        const saved = await catalog.Source.distinct('externalId',{source:'VNDB',externalId:{$in:data.results.map(row=>row.externalId)}})
        return res.json({more:data.more,genres:[...new Set(data.results.flatMap(row=>row.metadata.tags ?? []))].sort(),results:data.results.filter(row=>!saved.includes(row.externalId))})
    }
    if (!search) return res.json({results: [], more: false})
    res.json(await catalog.searchVndb(search, pageNumber(req.query.page)))
}))
router.get('/games/search', wrap(async (req, res) => {
    const search = text(req.query.search ?? '', 200, 'search')
    const classification = req.query.classification
    if (classification && !['GAME','VN', 'AVN'].includes(classification)) throw new GameError('Invalid classification')
    const query = {mergedInto: null, kind: {$in: ['GAME', 'VN', 'AVN', null]}, provisionalOwner: null}
    if (req.query.includeAdult !== 'true') query.adult = 'non-adult'
    if (search) {
        const literal = value => ({$regex:value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),$options:'i'})
        const contains = literal(search)
        // Only a search hint. Existing page visibility, redirects and source
        // verification still apply, and the caller never gets raw thread links.
        const handle = search.toLowerCase().replace(/^@/,'')
        const profiles = /^(?:(?:patreon|subscribestar|itch|x):)?[a-z0-9_-]{3,72}$/.test(handle)
            ? handle.includes(':') ? [handle] : ['patreon','subscribestar','itch','x'].map(site=>site+':'+handle)
            : []
        const threads = profiles.length
            ? await require('../../models/f95Credit').distinct('_id',{profiles:{$in:profiles}}) : []
        // Older pages can have searchable names only in their verified
        // source snapshot. Resolve them before pagination and visibility filters.
        const legacy = await catalog.Source.aggregate([
            {$match:{source:{$in:['F95','VNDB','STEAM','IGDB']},$or:[{'metadata.title':contains},
                ...(threads.length ? [{source:'F95',externalId:{$in:threads}}] : []),
                {previousTitles:contains},{'metadata.aliases':contains},{'metadata.aliases.title':contains}]}},
            {$match:{$expr:gameEvidenceProjection().title}},{$group:{_id:'$entityId'}},
        ])
        query.$or = [{title:contains},{developer:contains},{'overrides.title':contains},{'aliases.title':contains},
            {titleKeys:literal(search.normalize('NFKC').replace(/\s+/g,' '))},
            ...(legacy.length ? [{_id:{$in:legacy.map(row=>row._id)}}] : [])]
    }
    const page = pageNumber(req.query.page)
    const cards = req.query.paginated === 'true' && req.query.cards === 'true'
    const {games,sources,ratings,genres,more} = await browseGames(query,classification,page,{...browseOptions(req.query),cards})
    const results = games.map(game=>catalog.summarize(game,sources.filter(row=>String(row.entityId)===String(game._id)),
        {includeAdult:req.query.includeAdult==='true',rating:ratings.get(String(game._id))}))
    // Shared thread search expects an array; browse requests explicitly ask for a page.
    if (req.query.paginated !== 'true') return res.json(results)
    // Distinguish a filtered catalog from an unsuccessful search without
    // exposing titles or artwork to viewers who haven't opted in.
    const hidden = !!(query.adult && !games.length && page === 1 &&
        await catalog.Entity.exists({...query,adult:{$ne:'non-adult'}}))
    const items = cards ? results.map(({id,entityRef,title,description,developer,coverImage,genres,averageScore,sources})=>({
        id,entityRef,title,description:description.slice(0,600),developer,coverImage,genres,averageScore,
        sources:sources.map(({source,externalId,metadata})=>({source,externalId,
            metadata:{currentVersion:metadata.currentVersion,steamAppId:metadata.steamAppId}})),
    })) : results
    res.json({results:items,more,genres,hidden,igdb:require('../../providers/igdb').enabled()})
}))
router.post('/games/import', authenticateToken, wrap(async (req, res) => {
    await require('../../providers/budget').reserve(`GAME_WRITE:${owner(req)}`)
    const title = req.body.title === undefined ? undefined : publicText(req.body.title, 500)
    const {id,resolution} = await catalog.importGame(req.body.source, req.body.externalId ?? req.body.url, owner(req), {title,allAges:req.body.allAges===true})
    const binding = await workTracking(owner(req),String(id),{baseRevision:0,patch:{status:'planning'}},
        {game:true,keepExisting:true})
    res.status(201).json({...await catalog.gameDetail(id),resolution,binding})
}))
router.use(require('./steam')(wrap))
router.get('/games/:entityId', wrap(async (req, res) => {
    const id = req.params.entityId
    const includeAdult = req.query.includeAdult === 'true'
    if (!/^v[1-9]\d{0,14}$/.test(id)) return res.json(await catalog.gameDetail(id,{includeAdult}))
    // A provider preview is read-only. Resolve an existing page first and
    // persist a new identity only on an explicit list addition.
    const identity = sourceIdentity('VNDB',id)
    const linked = await catalog.Source.findOne({source:'VNDB',externalId:id}).select('entityId').lean()
    if (linked) return res.json(await catalog.gameDetail(linked.entityId,{includeAdult}))
    const result = await catalog.fetchSource(identity,{allAges:!includeAdult})
    if (result.externalId !== id) throw new GameError('VNDB returned a different game.',502)
    const {title,developer,description,aliases} = result.metadata
    res.json({id,providerPreview:true,coverImage:{large:result.metadata.image || ''},mediaType:'GAME',source:'VNDB',
        title:{english:title,userPreferred:title},description,developer,aliases,classifications:['VN'],genres:result.metadata.tags ?? [],
        providerRating:result.metadata.rating,averageScore:result.metadata.rating?.average ?? null,
        sources:[{...identity,metadata:{...result.metadata,image:undefined}}]})
}))
router.get('/games/:entityId/updates', wrap(async (req, res) => {
    const detail = await catalog.gameDetail(req.params.entityId)
    res.json(detail.sources.map(source => ({sourceRecordId: source.id, source: source.source, currentVersion: source.metadata.currentVersion ?? null, stale: source.stale, error: source.error, lastSuccessAt: source.lastSuccessAt})))
}))
router.post('/games/:entityId/refresh', authenticateToken, wrap(async (req, res) => {
    const game = await catalog.requireCurrentGame(req.params.entityId)
    const sources = await catalog.Source.find({entityId:game._id})
    const jobs = (await Promise.all(sources.map(source => catalog.enqueueRefresh(source, true)))).filter(Boolean)
    res.status(202).json({jobs: jobs.map(j => ({sourceRecordId: j._id, state: j.state, nextAt: j.nextAt})), message: jobs.length ? 'Refresh queued. Reload shortly to see results.' : 'No refreshable source is configured.'})
}))
router.get('/games/:entityId/source-suggestions', authenticateToken, admin, wrap(async (req, res) => {
    const game = await catalog.requireGame(req.params.entityId,{includeIntake:true})
    const manual = await Suggestion.find({entityId: game._id, state: 'pending'}).lean()
    const lookup = await catalog.Entity.findById(game._id).select('_id +vndbLookup').lean()
    if (!lookup?.vndbLookup?.candidates?.length) return res.json(manual)
    const sources = await catalog.Source.find({entityId:game._id}).lean()
    if (gamePageDetails(game,sources).workState !== 'details-under-review') return res.json(manual)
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
    const game = await catalog.requireCurrentGame(req.params.entityId)
    await require('../../providers/budget').reserve(`GAME_WRITE:${owner(req)}`)
    const identity = sourceIdentity(req.body.source, req.body.externalId ?? req.body.url)
    const suggestion = await catalog.writeEnrolledGame(game,session=>Suggestion.findOneAndUpdate(
        {entityId:game._id,source:identity.source,externalId:identity.externalId,user:owner(req)},
        {$setOnInsert:{url:identity.url,state:'pending'}},{upsert:true,new:true,session}))
    res.status(201).json(suggestion)
}))
router.post('/games/:entityId/sources', authenticateToken, admin, wrap(async (req, res) => {
    const source = await catalog.attachSource(req.params.entityId, req.body.source, req.body.externalId ?? req.body.url, owner(req))
    await Suggestion.updateMany({entityId: req.params.entityId, source: source.source, externalId: source.externalId}, {$set: {state: 'accepted'}})
    res.status(201).json(await catalog.gameDetail(req.params.entityId))
}))
router.patch('/games/:entityId', authenticateToken, admin, wrap(async (req, res) => {
    const previous = await catalog.requireCurrentGame(req.params.entityId)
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
    if (patch.classifications?.includes('AVN')) patch.adult = 'adult'
    if ((patch.classifications ?? previous.classifications).includes('AVN') && patch.adult === 'non-adult') throw new GameError('An adult visual novel cannot be classified as non-adult')
    if (Object.keys(patch).length || req.body.reviewComplete === true) {
        const sources = await catalog.Source.find({entityId: previous._id}).lean()
        const overrides = {...previous.overrides}
        for (const field of ['title','description']) if (patch['overrides.'+field] !== undefined) overrides[field] = patch['overrides.'+field]
        const next = {...previous,overrides,identityRevision:(previous.identityRevision ?? 0)+1}
        if (patch['overrides.title'] === '' && sources.length) next.title = `${sources[0].source} ${sources[0].externalId}`
        const page = gamePageDetails(next,sources)
        if (req.body.reviewComplete === true && page.missing.length) {
            throw new GameError('Enter a title and description before marking the details complete.')
        }
        const update = gamePagePatch(next,sources)
        update.$set = {...update.$set,...patch,title:page.title,workState:page.workState}
        update.$inc = {identityRevision:1}
        const result = await catalog.Entity.updateOne({_id:previous._id,mergedInto:null,
            identityRevision:previous.identityRevision ?? null,updatedAt:previous.updatedAt ?? null},update,{runValidators:true})
        if (!result.matchedCount) throw new GameError('This game changed. Reload before editing it.',409,'source_conflict')
    }
    res.json(await catalog.gameDetail(req.params.entityId))
}))
module.exports = {router, wrap, owner}
