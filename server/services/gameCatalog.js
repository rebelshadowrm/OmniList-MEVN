const mongoose = require('mongoose')
const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const Job = require('../models/gameRefreshJob')
const ListItem = require('../models/mediaListItem')
const {GameError, sourceIdentity, gameRef, objectId} = require('../utils/gameInput')
const {createVndbProvider} = require('../utils/vndbProvider')
const {createF95Provider} = require('../providers/f95')
const {requestJson} = require('../providers/http')
const {budgeted} = require('../providers/budget')
const Catalog = require('./companionCatalog')
const {enqueueRefresh} = require('./gameRefreshQueue')
const {gameArtwork,own} = require('./pageArtwork')
const {mergeGood} = require('./pageArchive')

const searchCacheSchema = new mongoose.Schema({_id: String, result: mongoose.Schema.Types.Mixed, expiresAt: Date}, {collection: 'gameSearchCache'})
searchCacheSchema.index({expiresAt: 1}, {expireAfterSeconds: 0})
const SearchCache = mongoose.model('GameSearchCache', searchCacheSchema)

function enabledGameProviders() {
    const enabled = new Set((process.env.OMNILIST_GAME_ENROLLMENT_PROVIDERS ?? '').split(',')
        .map(value => value.trim().toUpperCase()).filter(value => ['F95','VNDB'].includes(value)))
    if (!process.env.F95_PROVIDER || process.env.F95_PROVIDER === 'disabled') enabled.delete('F95')
    return enabled
}

async function rememberGameEvidence(provider, results) {
    const distinct = new Map(results.map(result => [result.externalId,result]))
    if (!distinct.size) return
    const expiresAt = new Date(Date.now() + 15 * 60_000)
    await SearchCache.bulkWrite([...distinct].map(([externalId,result]) => ({updateOne:{
        filter:{_id:'verified:' + provider + ':' + externalId},
        update:{$set:{result,expiresAt}}, upsert:true,
    }})))
}

async function readGameEvidence(provider, externalId) {
    const cached = await SearchCache.findOne({_id:'verified:' + provider + ':' + externalId,
        expiresAt:{$gt:new Date()}}).select('result').lean()
    return cached?.result
}

// A batch of missing Desktop pages may already have fresh, independently
// checked provider results. Only project the identity needed for comparison.
// Leave enough lifetime for the subsequent authenticated page save.
async function cachedF95Titles(threads) {
    const available = new Map()
    if (!threads.length || !enabledGameProviders().has('F95')) return available
    const keys = threads.map(id => 'verified:F95:' + id)
    const cached = await SearchCache.find({_id: {$in:keys},expiresAt:{$gt:new Date(Date.now()+60_000)}})
        .select('result.externalId result.metadata.threadId result.metadata.threadUrl result.metadata.title result.metadata.developer').lean()
    for (const {_id,result} of cached) {
        const id = result?.externalId
        const meta = result?.metadata
        if (_id !== 'verified:F95:' + id || meta?.threadId !== id ||
            meta.threadUrl !== sourceIdentity('F95',id).url || typeof meta.title !== 'string' || !meta.title.trim()) continue
        available.set(id,{externalId:id,title:meta.title,developer:meta.developer ?? null})
    }
    return available
}

async function fetchSource(identity) {
    const request = (...args) => budgeted(identity.source, () => requestJson(...args))
    if (identity.source === 'VNDB') return createVndbProvider(request).detail(identity.externalId)
    if (identity.source === 'F95') {
        // Fast + full are one bounded operation; use the same shared budget for all processes.
        return budgeted('F95', () => createF95Provider().getThread(identity.externalId))
    }
    throw new GameError('This source is link-only', 400, 'unsupported')
}

async function cachedVndb(search, page = 1, session = null) {
    const match = await SearchCache.findOne({_id: `${search.toLowerCase()}:${page}`,expiresAt:{$gt:new Date()}})
        .select('result').session(session).lean()
    return match?.result
}

async function searchVndb(search, page = 1) {
    const key = `${search.toLowerCase()}:${page}`
    const cached = await cachedVndb(search,page)
    if (cached) return cached
    const data = await budgeted('VNDB', () => createVndbProvider().search(search, page))
    await SearchCache.updateOne({_id: key}, {$set: {result: data, expiresAt: new Date(Date.now() + 15 * 60_000)}}, {upsert: true})
    return data
}

function snapshotPatch(result,previous) {
    const now = new Date()
    const metadata = mergeGood(previous,result.metadata)
    if (own.test(metadata.image)) metadata.imageUnavailable=false
    return {metadata, ...(result.imageSource && {imageSource:result.imageSource}),
        fetchedVia: result.fetchedVia, schemaVersion: result.schemaVersion,
        changeToken: result.changeToken, upstreamCachedAt: result.upstreamCachedAt,
        lastAttemptAt: now, lastSuccessAt: now, freshUntil: new Date(+now + 6 * 60 * 60_000), error: null}
}

// Reserve the source first. Its stable entityId lets a retry recover a crash between
// the two writes, without orphan entities or requiring a MongoDB replica set.
async function materializeSource(identity, result, user, {session, title} = {}) {
    let source
    const insert = {...identity, entityId: new mongoose.Types.ObjectId(), linkedBy: user,
        ...(result ? snapshotPatch(result) : {})}
    try {
        source = await Source.findOneAndUpdate({source: identity.source, externalId: identity.externalId}, {$setOnInsert: insert}, {upsert: true, new: true, runValidators: true, session})
    } catch (error) {
        if (error.code !== 11000 || session) throw error
        source = await Source.findOne({source: identity.source, externalId: identity.externalId})
    }
    await Entity.updateOne({_id: source.entityId}, {$setOnInsert: {
        title: source.metadata?.title || title || `${source.source} ${source.externalId}`,
        classifications: source.source === 'VNDB' ? ['VN'] : [], adult: 'unknown', kind: 'GAME',
        workState:source.metadata?.title ? 'identified' : 'details-under-review',
    }}, {upsert: true, runValidators: true, session})
    return source.entityId
}

async function importGame(provider, input, user, {title} = {}) {
    const identity = sourceIdentity(provider, input)
    if (!['VNDB', 'F95'].includes(identity.source)) throw new GameError('Start a game with VNDB or an F95 thread; attach storefronts afterwards')
    const existing = await Source.findOne({source: identity.source, externalId: identity.externalId})
    if (existing) {
        await materializeSource(identity, null, user)
        return {id:existing.entityId, resolution:existing.metadata?.title ? 'identified' : 'incomplete'}
    }
    // Disabled F95 can still be saved as a clearly labeled link; no invented metadata.
    let result, resolution = 'not-searched'
    if (identity.source !== 'F95' || (process.env.F95_PROVIDER && process.env.F95_PROVIDER !== 'disabled')) {
        try {
            result = await gameArtwork(await fetchSource(identity))
            resolution = 'identified'
        } catch (error) {
            resolution = error.status === 401 ? 'authentication-required' : error.status === 404 ? 'no-match' : 'retryable'
        }
    }
    const id = await materializeSource(identity, result, user, {title})
    return {id,resolution}
}

async function requireGame(id) {
    const game = await Catalog.byId(null,objectId(id),null,new Set(),query=>query.select('+packageCover'))
    if (!game || !['GAME','VN','AVN',null].includes(game.kind ?? null)) throw new GameError('Game not found', 404, 'not_found')
    return game
}

// This selection is shared by the Website and the signed-in companion.
// Never replace a verified page with a cover from somebody's installation.
function pageCover(game, sources) {
    const verified = sources.filter(row=>row.lastSuccessAt && row.metadata?.title &&
        (row.source==='F95'||row.source==='VNDB'))
    for (const source of ['VNDB','F95']) {
        const record = verified.find(row=>row.source===source && own.test(row.metadata.image))
        if (record) return {source,path:record.metadata.image}
    }
    if (!verified.length && game.workState==='details-under-review' && own.test(game.packageCover)) {
        return {source:'package',path:game.packageCover}
    }
}

function summarize(game, sources = []) {
    const ordered = [...sources].sort((a, b) => (a.source === 'VNDB' ? -1 : 1) - (b.source === 'VNDB' ? -1 : 1))
    const choose = field => {
        if (game.overrides?.[field]) return {value: game.overrides[field], sourceRecordId: null, manual: true}
        const src = ordered.find(item => item.metadata?.[field])
        return {value: src?.metadata[field] ?? (field === 'title' ? game.title : ''), sourceRecordId: src ? String(src._id) : null}
    }
    const title = choose('title'), description = choose('description'), image = pageCover(game,sources)
    return {id: String(game._id), catalogEntityId: String(game._id), mediaType: 'GAME', source: 'OMNILIST', entityRef: gameRef(game._id),
        title: {english: title.value, userPreferred: title.value}, description: description.value,
        // Covers with unknown content classification are withheld from general UI.
        coverImage: {large: game.adult === 'non-adult' ? image?.path ?? '' : ''},
        classifications: game.classifications, adult: game.adult,
        workState:sources.some(source => source.lastSuccessAt && source.metadata?.title) ? 'identified' : game.workState ?? 'identified',
        ...(game.gameEngine && {engine:game.gameEngine}),
        ...(game.developer && {developer:game.developer}),
        ...(game.aliases?.length && {aliases:game.aliases.map(alias => alias.title).filter(Boolean)}),
        provenance: {title, description},
        progressTotal: 100, progressUnit: 'percent', format: 'GAME', sources: sources.map(item => ({
            id: String(item._id), source: item.source, externalId: item.externalId, url: item.url, relation: item.relation,
            metadata: {...item.metadata, image: undefined}, fetchedVia: item.fetchedVia, lastSuccessAt: item.lastSuccessAt,
            lastAttemptAt: item.lastAttemptAt, upstreamCachedAt: item.upstreamCachedAt,
            stale: !item.freshUntil || +new Date(item.freshUntil) <= Date.now(), error: item.error?.code ? item.error : null,
        }))}
}

async function repairGameImage(source) {
    if (!source.metadata?.image || own.test(source.metadata.image)) return
    const locked = await Source.updateOne({_id:source._id,'metadata.image':source.metadata.image,
        $or:[{artworkRetryAt:null},{artworkRetryAt:{$lte:new Date()}}]},
    {$set:{artworkRetryAt:new Date(Date.now()+3600000)}})
    if (!locked.modifiedCount) return
    const next=await gameArtwork({metadata:source.metadata})
    if (!own.test(next.metadata.image)) return
    const updated=await Source.updateOne({_id:source._id,'metadata.image':source.metadata.image},
        {$set:{'metadata.image':next.metadata.image,'metadata.imageUnavailable':false,imageSource:next.imageSource},
            $unset:{artworkRetryAt:1}})
    if (updated.modifiedCount) source.metadata=next.metadata
}

async function gameDetail(id, {refresh = false} = {}) {
    const game = await requireGame(id)
    const sources = await Source.find({entityId: game._id}).lean()
    await Promise.all(sources.map(row=>repairGameImage(row).catch(()=>{})))
    if (refresh) await Promise.all(sources.map(source => enqueueRefresh(source)))
    const ratings = await ListItem.aggregate([
        {$match: {catalogEntityId: game._id, rating: {$gte: 1, $lte: 10}, companionPrivate: {$ne: true}}},
        {$group: {_id: '$user', rating: {$max: '$rating'}}},
        {$group: {_id: null, average: {$avg: '$rating'}, count: {$sum: 1}}},
    ])
    return {...summarize(game, sources), communityRating: {average: ratings[0]?.average ?? null, count: ratings[0]?.count ?? 0, scale: 10, source: 'OMNILIST'}}
}

async function attachSource(entityId, provider, input, user) {
    await requireGame(entityId)
    const identity = sourceIdentity(provider, input)
    const existing = await Source.findOne({source: identity.source, externalId: identity.externalId})
    if (existing) {
        if (String(existing.entityId) !== String(entityId)) throw new GameError('Source already belongs to another game; a reviewed merge is required', 409, 'source_conflict')
        return existing
    }
    let source
    try { source = await Source.create({...identity, entityId, linkedBy: user}) } catch (error) {
        if (error.code === 11000) throw new GameError('Source was linked concurrently; reload before retrying', 409, 'source_conflict')
        throw error
    }
    await enqueueRefresh(source)
    return source
}

async function resolveGamePayload(payload) {
    const domain = String(payload.mediaType ?? payload.entityRef?.domain ?? '').toUpperCase()
    const provider = String(payload.source ?? payload.entityRef?.provider ?? '').toUpperCase()
    if (!['GAME', 'VN', 'AVN'].includes(domain) && provider !== 'OMNILIST') return null
    const id = payload.catalogEntityId ?? payload.entityRef?.externalId ?? payload.externalId ?? payload.sourceId ?? payload.subjectId ?? payload.mediaId ?? payload.id
    if (provider === 'OMNILIST' || payload.catalogEntityId) return requireGame(id)
    const identity = sourceIdentity(provider, String(id ?? ''))
    const source = await Source.findOne({source: identity.source, externalId: identity.externalId})
    if (!source) throw new GameError('Import this source before using it in your library or discussions', 404, 'not_found')
    return requireGame(source.entityId)
}
module.exports = {Entity, Source, Job, fetchSource, snapshotPatch, materializeSource, importGame, requireGame, summarize, gameDetail, enqueueRefresh, attachSource, searchVndb, cachedVndb, resolveGamePayload, enabledGameProviders, rememberGameEvidence, readGameEvidence, cachedF95Titles, pageCover, repairGameImage}
