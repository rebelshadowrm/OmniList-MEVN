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

const searchCacheSchema = new mongoose.Schema({_id: String, result: mongoose.Schema.Types.Mixed, expiresAt: Date}, {collection: 'gameSearchCache'})
searchCacheSchema.index({expiresAt: 1}, {expireAfterSeconds: 0})
const SearchCache = mongoose.model('GameSearchCache', searchCacheSchema)

async function fetchSource(identity) {
    const request = (...args) => budgeted(identity.source, () => requestJson(...args))
    if (identity.source === 'VNDB') return createVndbProvider(request).detail(identity.externalId)
    if (identity.source === 'F95') {
        // Fast + full are one bounded operation; use the same shared budget for all processes.
        return budgeted('F95', () => createF95Provider().getThread(identity.externalId))
    }
    throw new GameError('This source is link-only', 400, 'unsupported')
}

async function searchVndb(search, page = 1) {
    const key = `${search.toLowerCase()}:${page}`
    const cached = await SearchCache.findOne({_id: key, expiresAt: {$gt: new Date()}}).lean()
    if (cached) return cached.result
    const data = await budgeted('VNDB', () => createVndbProvider().search(search, page))
    await SearchCache.updateOne({_id: key}, {$set: {result: data, expiresAt: new Date(Date.now() + 15 * 60_000)}}, {upsert: true})
    return data
}

function snapshotPatch(result) {
    const now = new Date()
    return {metadata: result.metadata, fetchedVia: result.fetchedVia, schemaVersion: result.schemaVersion,
        changeToken: result.changeToken, upstreamCachedAt: result.upstreamCachedAt,
        lastAttemptAt: now, lastSuccessAt: now, freshUntil: new Date(+now + 6 * 60 * 60_000), error: null}
}

// Reserve the source first. Its stable entityId lets a retry recover a crash between
// the two writes, without orphan entities or requiring a MongoDB replica set.
async function materializeSource(identity, result, user) {
    let source
    const insert = {...identity, entityId: new mongoose.Types.ObjectId(), linkedBy: user,
        ...(result ? snapshotPatch(result) : {})}
    try {
        source = await Source.findOneAndUpdate({source: identity.source, externalId: identity.externalId}, {$setOnInsert: insert}, {upsert: true, new: true, runValidators: true})
    } catch (error) {
        if (error.code !== 11000) throw error
        source = await Source.findOne({source: identity.source, externalId: identity.externalId})
    }
    await Entity.updateOne({_id: source.entityId}, {$setOnInsert: {
        title: source.metadata?.title || `${source.source} ${source.externalId}`,
        classifications: source.source === 'VNDB' ? ['VN'] : [], adult: 'unknown', kind: 'GAME',
    }}, {upsert: true, runValidators: true})
    return source.entityId
}

async function importGame(provider, input, user) {
    const identity = sourceIdentity(provider, input)
    if (!['VNDB', 'F95'].includes(identity.source)) throw new GameError('Start a game with VNDB or an F95 thread; attach storefronts afterwards')
    const existing = await Source.findOne({source: identity.source, externalId: identity.externalId})
    if (existing) {
        await materializeSource(identity, null, user)
        return existing.entityId
    }
    // Disabled F95 can still be saved as a clearly labeled link; no invented metadata.
    const result = identity.source === 'F95' && (!process.env.F95_PROVIDER || process.env.F95_PROVIDER === 'disabled') ? null : await fetchSource(identity)
    return materializeSource(identity, result, user)
}

async function requireGame(id) {
    const game = await Entity.findOne({_id: objectId(id), kind: {$in: ['GAME', 'VN', 'AVN', null]}, provisionalOwner: null}).lean()
    if (!game) throw new GameError('Game not found', 404, 'not_found')
    if (game.mergedInto) throw new GameError('Game has moved', 409, 'merged')
    return game
}

function summarize(game, sources = []) {
    const ordered = [...sources].sort((a, b) => (a.source === 'VNDB' ? -1 : 1) - (b.source === 'VNDB' ? -1 : 1))
    const choose = field => {
        if (game.overrides?.[field]) return {value: game.overrides[field], sourceRecordId: null, manual: true}
        const src = ordered.find(item => item.metadata?.[field])
        return {value: src?.metadata[field] ?? (field === 'title' ? game.title : ''), sourceRecordId: src ? String(src._id) : null}
    }
    const title = choose('title'), description = choose('description'), image = choose('image')
    return {id: String(game._id), catalogEntityId: String(game._id), mediaType: 'GAME', source: 'OMNILIST', entityRef: gameRef(game._id),
        title: {english: title.value, userPreferred: title.value}, description: description.value,
        // Covers with unknown content classification are withheld from general UI.
        coverImage: {large: game.adult === 'non-adult' ? image.value : ''},
        classifications: game.classifications, adult: game.adult, provenance: {title, description},
        progressTotal: 100, progressUnit: 'percent', format: 'GAME', sources: sources.map(item => ({
            id: String(item._id), source: item.source, externalId: item.externalId, url: item.url, relation: item.relation,
            metadata: {...item.metadata, image: undefined}, fetchedVia: item.fetchedVia, lastSuccessAt: item.lastSuccessAt,
            lastAttemptAt: item.lastAttemptAt, upstreamCachedAt: item.upstreamCachedAt,
            stale: !item.freshUntil || +new Date(item.freshUntil) <= Date.now(), error: item.error?.code ? item.error : null,
        }))}
}

async function gameDetail(id, {refresh = true} = {}) {
    const game = await requireGame(id)
    const sources = await Source.find({entityId: game._id}).lean()
    if (refresh) await Promise.all(sources.map(source => enqueueRefresh(source)))
    const ratings = await ListItem.aggregate([
        {$match: {catalogEntityId: game._id, rating: {$gte: 1, $lte: 10}, companionPrivate: {$ne: true}}},
        {$group: {_id: '$user', rating: {$max: '$rating'}}},
        {$group: {_id: null, average: {$avg: '$rating'}, count: {$sum: 1}}},
    ])
    return {...summarize(game, sources), communityRating: {average: ratings[0]?.average ?? null, count: ratings[0]?.count ?? 0, scale: 10, source: 'OMNILIST'}}
}

async function enqueueRefresh(source, force = false) {
    if (!['VNDB', 'F95'].includes(source.source)) return null
    if (source.source === 'F95' && (!process.env.F95_PROVIDER || process.env.F95_PROVIDER === 'disabled')) return null
    if (!force && source.freshUntil && +source.freshUntil > Date.now()) return null
    // A page view doesn't restart exhausted jobs; explicit refresh may, after cooldown.
    try { await Job.updateOne({_id: source._id}, {$setOnInsert: {state: 'pending', attempts: 0, nextAt: new Date()}}, {upsert: true}) } catch (e) { if (e.code !== 11000) throw e }
    const allowed = force ? ['done', 'failed'] : ['done']
    await Job.updateOne({_id: source._id, state: {$in: allowed}, updatedAt: {$lte: new Date(Date.now() - 60_000)}}, {$set: {state: 'pending', attempts: 0, nextAt: new Date(), error: null}})
    return Job.findById(source._id).lean()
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
module.exports = {Entity, Source, Job, fetchSource, snapshotPatch, materializeSource, importGame, requireGame, summarize, gameDetail, enqueueRefresh, attachSource, searchVndb, resolveGamePayload}
