const mongoose = require('mongoose')
const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const Job = require('../models/gameRefreshJob')
const {gameFacets,communityRatings} = require('./gameBrowse')
const {GameError, sourceIdentity, gameRef, objectId} = require('../utils/gameInput')
const {createVndbProvider} = require('../utils/vndbProvider')
const {createF95Provider} = require('../providers/f95')
const {requestJson} = require('../providers/http')
const {budgeted} = require('../providers/budget')
const Catalog = require('./companionCatalog')
const {enqueueRefresh} = require('./gameRefreshQueue')
const {gameArtwork,own} = require('./pageArtwork')
const {mergeGood} = require('./pageArchive')
const {gamePageDetails,gamePagePatch,verifiedGameSource,syntheticGameTitle} = require('./gamePageDetails')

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

async function readGameEvidence(provider, externalId, session = null) {
    const cached = await SearchCache.findOne({_id:'verified:' + provider + ':' + externalId,
        expiresAt:{$gt:new Date()}}).select('result').session(session).lean()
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

async function fetchSource(identity, {allAges=false} = {}) {
    const request = (...args) => budgeted(identity.source, () => requestJson(...args))
    if (identity.source === 'IGDB') return require('../providers/igdb').detail(identity.externalId,{allAges})
    if (identity.source === 'STEAM') return require('../providers/steam').detail(identity.externalId,{allAges})
    if (identity.source === 'VNDB') {
        const provider = createVndbProvider(request)
        return allAges ? provider.publicDetail(identity.externalId) : provider.detail(identity.externalId)
    }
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

async function browseVndb(search, page, includeAdult, options = {}) {
    // This filter changes the candidate set. Keep it out of the matching
    // cache used by desktop ingestion and administrator review.
    const key = JSON.stringify(['browse',search.toLowerCase(),page,includeAdult,options])
    const cached = await SearchCache.findOne({_id:key,expiresAt:{$gt:new Date()}}).select('result').lean()
    if (cached) return cached.result
    const data = await budgeted('VNDB', () => createVndbProvider().browse(search,page,includeAdult,options))
    await SearchCache.updateOne({_id:key},{$set:{result:data,expiresAt:new Date(Date.now()+15*60_000)}},{upsert:true})
    return data
}

function snapshotPatch(result,previous,identity) {
    const now = new Date()
    // Check the response before merging. An older, good thread ID must never
    // make a mismatched or empty response look valid.
    if (identity && (['source','externalId','url'].some(key=>result[key] != null && result[key] !== identity[key]) ||
        !verifiedGameSource({source:identity.source,externalId:identity.externalId,url:identity.url,
            lastSuccessAt:now,metadata:result.metadata}))) {
        throw new GameError('The provider returned a different or incomplete game identity',502,'schema_mismatch')
    }
    if (identity?.source === 'F95' && previous) {
        const same = id => {
            try { return sourceIdentity('F95',String(id)).externalId === identity.externalId } catch { return false }
        }
        if (previous.threadId != null && !same(previous.threadId) || previous.threadUrl && !same(previous.threadUrl)) {
            throw new GameError('A previous snapshot belongs to another thread. Review this source.',409,'source_conflict')
        }
    }
    const metadata = mergeGood(previous,result.metadata)
    if (own.test(metadata.image)) metadata.imageUnavailable=false
    return {metadata, ...(result.imageSource && {imageSource:result.imageSource}),
        fetchedVia: result.fetchedVia, schemaVersion: result.schemaVersion,
        changeToken: result.changeToken, upstreamCachedAt: result.upstreamCachedAt,
        lastAttemptAt: now, lastSuccessAt: now, freshUntil: new Date(+now + 6 * 60 * 60_000), error: null}
}

// A concurrent image repair must survive a text refresh. If another successful
// refresh won the race, keep that newer snapshot instead of replaying this one.
async function saveGameSnapshot(source,result,{session} = {}) {
    const {_id,entityId,source:provider,externalId,url} = source
    const identity = {_id,entityId,source:provider,externalId,url}
    for (let attempt=0; attempt<3; attempt++) {
        const snapshot = snapshotPatch(result,source.metadata,identity)
        const update = {$set:snapshot}
        if (verifiedGameSource(source) && source.metadata.title.trim() !== snapshot.metadata.title.trim()) {
            update.$addToSet = {previousTitles:source.metadata.title.trim()}
        }
        const current = await Source.findOneAndUpdate({...identity,updatedAt:source.updatedAt ?? null,
            lastSuccessAt:source.lastSuccessAt ?? null,'metadata.image':{$eq:source.metadata?.image ?? null}},
            update,{new:true,session,runValidators:true}).lean()
        if (current) return current
        const latest = await Source.findOne(identity).session(session ?? null).lean()
        if (!latest || Number(latest.lastSuccessAt ?? 0) !== Number(source.lastSuccessAt ?? 0)) return latest
        source = latest
    }
    throw new GameError('Game source changed during refresh',409,'source_conflict')
}

async function refreshGamePage(entityId,{session} = {}) {
    const active = {_id:entityId,kind:{$in:['GAME','VN','AVN',null]},provisionalOwner:null,mergedInto:null}
    for (let attempt=0; attempt<3; attempt++) {
        const game = await Entity.findOne(active).select('+workIntakeKey').session(session ?? null).lean()
        if (!game) return
        const sources = await Source.find({entityId}).session(session ?? null)
            .select('entityId source externalId url lastSuccessAt previousTitles metadata.title metadata.aliases metadata.description ' +
                'metadata.developer metadata.threadId metadata.threadUrl').lean()
        const patch = gamePagePatch(game,sources,{addVn:!game.identityRevision})
        if (syntheticGameTitle(game) && sources.some(verifiedGameSource)) patch.$unset = {'overrides.title':1}
        if (!Object.keys(patch).length) return
        const updated = await Entity.updateOne({...active,identityRevision:game.identityRevision ?? null,
            updatedAt:game.updatedAt ?? null},patch,{session,runValidators:true})
        if (updated.matchedCount) return
    }
    throw new GameError('Game page changed during refresh',409,'source_conflict')
}

// Reserve the source first. Its stable entityId lets a retry recover a crash between
// the two writes, without orphan entities or requiring a MongoDB replica set.
async function materializeSource(identity, result, user, {session, title} = {}) {
    let source
    const now = new Date()
    const insert = {...identity, entityId: new mongoose.Types.ObjectId(), linkedBy: user,
        createdAt:now,updatedAt:now,
        ...(result ? snapshotPatch(result,undefined,identity) : {})}
    try {
        source = await Source.findOneAndUpdate({source:identity.source,externalId:identity.externalId},
            {$setOnInsert:insert},{upsert:true,new:true,runValidators:true,session,timestamps:false})
    } catch (error) {
        if (error.code !== 11000 || session) throw error
        source = await Source.findOne({source: identity.source, externalId: identity.externalId})
    }
    if (result && String(source.entityId) !== String(insert.entityId)) {
        source = await saveGameSnapshot(source,result,{session})
        if (!source) throw new GameError('Source changed during import',409,'source_conflict')
    }
    const details = gamePageDetails({title:verifiedGameSource(source) ? source.metadata.title :
        title || `${source.source} ${source.externalId}`},[source],{addVn:true})
    const saved = await Entity.updateOne({_id: source.entityId}, {$setOnInsert: {
        createdAt:now,updatedAt:now,
        title:details.title,titleKeys:details.titleKeys,aliases:details.aliases,
        ...(details.developer && {developer:details.developer}),
        classifications:details.classifications,adult:result?.allAges && ['VNDB','STEAM','IGDB'].includes(identity.source) ? 'non-adult' : 'unknown',kind:'GAME',workState:details.workState,
    }}, {upsert:true,runValidators:true,session,timestamps:false})
    if (saved.matchedCount) await refreshGamePage(source.entityId,{session})
    return source.entityId
}

async function importGame(provider, input, user, {title,allAges=false} = {}) {
    const identity = sourceIdentity(provider, input)
    if (!['VNDB', 'F95','STEAM','IGDB'].includes(identity.source)) throw new GameError('Choose a VNDB, Steam, IGDB or F95 listing')
    const existing = await Source.findOne({source: identity.source, externalId: identity.externalId})
    if (existing && (!['STEAM','IGDB'].includes(identity.source) || verifiedGameSource(existing))) {
        await materializeSource(identity, null, user)
        return {id:existing.entityId, resolution:verifiedGameSource(existing) ? 'identified' : 'incomplete'}
    }
    // Disabled F95 can still be saved as a clearly labeled link; no invented metadata.
    let result, resolution = 'not-searched'
    if (identity.source !== 'F95' || (process.env.F95_PROVIDER && process.env.F95_PROVIDER !== 'disabled')) {
        try {
            result = await gameArtwork(await fetchSource(identity,{allAges}))
            resolution = 'identified'
        } catch (error) {
            if (['STEAM','IGDB'].includes(identity.source)) throw error
            resolution = error.status === 401 ? 'authentication-required' : error.status === 404 ? 'no-match' : 'retryable'
        }
    }
    if (result && (identity.source==='STEAM' || identity.source==='IGDB' && result.metadata.steamAppId)) {
        const matches=await require('./gameStoreLinks').storeLinks(identity.source,[result])
        const id=matches.get(identity.externalId)
        if(id && !existing){
            const game=await requireGame(id)
            if(allAges && game.adult!=='non-adult')throw new GameError('Game unavailable for this filter',404,'not_found')
            return {id:game._id,resolution:'identified'}
        }
    }
    const id = await materializeSource(identity, result, user, {title})
    return {id,resolution}
}

async function requireGame(id,{includeIntake = false} = {}) {
    const game = await Catalog.byId(null,objectId(id),null,new Set(),query=>query.select(includeIntake ?
        '+packageCover +workIntakeKey +installEvidence' : '+packageCover'))
    if (!game || !['GAME','VN','AVN',null].includes(game.kind ?? null)) throw new GameError('Game not found', 404, 'not_found')
    return game
}

// Bookmarks follow approved redirects. A write needs the ID the user saw
// when they opened the form, even if the replacement has the same title.
async function requireCurrentGame(id) {
    const game = await requireGame(id,{includeIntake:true})
    if (String(game._id) !== String(id).toLowerCase()) {
        throw new GameError('This page moved. Open the current game before saving changes.',409,'source_conflict')
    }
    return game
}

// This selection is shared by the Website and the signed-in companion.
// Never replace a verified page with a cover from somebody's installation.
function pageCover(game, sources) {
    const verified = sources.filter(row=>verifiedGameSource(row) &&
        (!game._id || String(row.entityId)===String(game._id)))
    for (const source of ['F95','VNDB','STEAM','IGDB']) {
        const record = verified.find(row=>row.source===source && own.test(row.metadata.image))
        if (record) return {source,path:record.metadata.image}
    }
    // The artwork on an explicitly archived, removed thread is still usable.
    // It supplies no evidence of a current release or a successful lookup.
    const archive=sources.find(row=>row.source==='F95' && row.metadata?.historical===true &&
        String(row.entityId)===String(game._id) && row.metadata.threadId===row.externalId &&
        row.metadata.threadUrl===row.url && own.test(row.metadata.image))
    if (archive) return {source:'F95',path:archive.metadata.image}
    if (!verified.length && own.test(game.packageCover)) {
        return {source:'package',path:game.packageCover}
    }
}

function coverPath(game, sources, includeAdult) {
    if (!includeAdult && game.adult !== 'non-adult') return ''
    const path = pageCover(game,sources)?.path
    return path && game.adult !== 'non-adult' ? path+'?includeAdult=true' : path || ''
}

function summarize(game, sources = [], {includeAdult = false, rating} = {}) {
    const page = gamePageDetails(game,sources)
    const facets = gameFacets(game,sources,rating)
    return {id: String(game._id), catalogEntityId: String(game._id), mediaType: 'GAME', source: 'OMNILIST', entityRef: gameRef(game._id),
        title: {english:page.title,userPreferred:page.title}, description:page.description,
        // Covers with unknown content classification are withheld from general UI.
        coverImage: {large: coverPath(game,sources,includeAdult)},
        ...facets,adult:game.adult,workState:page.workState,missing:page.missing,
        ...(game.gameEngine && {engine:game.gameEngine}),
        ...(page.developer && {developer:page.developer}),
        ...(page.aliases.length && {aliases:page.aliases.map(alias => alias?.title).filter(Boolean)}),
        provenance:page.provenance,
        progressTotal: 100, progressUnit: 'percent', format: 'GAME', sources: sources.map(item => ({
            id: String(item._id), source: item.source, externalId: item.externalId, url: require('../providers/igdb').publicUrl(item), relation: item.relation,
            metadata: {...item.metadata, image: undefined}, fetchedVia: item.fetchedVia, lastSuccessAt: item.lastSuccessAt,
            lastAttemptAt: item.lastAttemptAt, upstreamCachedAt: item.upstreamCachedAt,
            stale: !item.freshUntil || +new Date(item.freshUntil) <= Date.now(), error: item.error?.code ? item.error : null,
        }))}
}

async function repairGameImage(source) {
    if (!source.metadata?.image || own.test(source.metadata.image) || !verifiedGameSource(source)) return
    // A queued image repair may finish after an edit, a source reassignment,
    // or another repair. Only the original snapshot and lease can accept it.
    const snapshot={_id:source._id,entityId:source.entityId,source:source.source,externalId:source.externalId,
        url:source.url,lastSuccessAt:source.lastSuccessAt,'metadata.title':source.metadata.title,
        'metadata.image':source.metadata.image,...(source.source==='F95' && {
            'metadata.threadId':source.externalId,'metadata.threadUrl':source.url})}
    const lease=new Date(Date.now()+3600000)
    const locked = await Source.updateOne({...snapshot,
        $or:[{artworkRetryAt:null},{artworkRetryAt:{$lte:new Date()}}]},
    {$set:{artworkRetryAt:lease}})
    if (!locked.modifiedCount) return
    const next=await gameArtwork({metadata:source.metadata})
    if (!own.test(next.metadata.image)) return
    const updated=await Source.updateOne({...snapshot,artworkRetryAt:lease},
        {$set:{'metadata.image':next.metadata.image,'metadata.imageUnavailable':false,imageSource:next.imageSource},
            $unset:{artworkRetryAt:1}})
    if (updated.modifiedCount) source.metadata=next.metadata
}

async function gameDetail(id, {refresh = false, includeAdult = false} = {}) {
    const game = await requireGame(id,{includeIntake:true})
    const sources = await Source.find({entityId: game._id}).lean()
    await Promise.all(sources.map(row=>repairGameImage(row).catch(()=>{})))
    if (refresh) await Promise.all(sources.map(source => enqueueRefresh(source)))
    const ratings = await communityRatings([game._id])
    const summary=summarize(game,sources,{includeAdult,rating:ratings.get(String(game._id))})
    const credits=require('./installationEvidence').credits(game,sources)
    if (credits.length) {
        summary.installationCredits=credits
        summary.aliases=[...new Set([...(summary.aliases || []),...credits.map(e=>e.title).filter(t=>t && t!==summary.title.userPreferred)])]
    }
    return summary
}

// Serialize personal writes with a possible reviewed redirect. A standalone
// catalogue without replica-set transactions cannot run the merge route.
async function writeEnrolledGame(game,write) {
    if (!game.workIntakeKey && !require('./companionReadiness').available()) {
        const hello = await Entity.db.db.command({hello:1})
        if (!hello.setName && hello.msg !== 'isdbgrid') return write(null)
    }
    let saved
    await Entity.db.transaction(async session => {
        const fence = await Entity.updateOne({_id:game._id,provisionalOwner:null,mergedInto:null,
            ...(game.workIntakeKey && {workIntakeKey:game.workIntakeKey}),identityRevision:game.identityRevision ?? null},
            {$inc:{workWriteFence:1}},{session,timestamps:false})
        if (!fence.matchedCount) throw new GameError('This game changed. Refresh the page before saving.',409,'concurrent_change')
        saved = await write(session)
    })
    return saved
}

async function attachSource(entityId, provider, input, user) {
    const game = await requireCurrentGame(entityId)
    const identity = sourceIdentity(provider, input)
    const existing = await Source.findOne({source: identity.source, externalId: identity.externalId})
    if (existing) {
        if (String(existing.entityId) !== String(entityId)) throw new GameError('Source already belongs to another game; a reviewed merge is required', 409, 'source_conflict')
        await refreshGamePage(entityId)
        return existing
    }
    let source
    try {
        source = await writeEnrolledGame(game,async session => {
            const [created] = await Source.create([{...identity,entityId,linkedBy:user}],{session})
            return created
        })
    } catch (error) {
        if (error.code === 11000) throw new GameError('Source was linked concurrently; reload before retrying', 409, 'source_conflict')
        throw error
    }
    await enqueueRefresh(source)
    await refreshGamePage(entityId)
    return source
}

async function resolveGamePayload(payload,{write = false} = {}) {
    const domain = String(payload.mediaType ?? payload.entityRef?.domain ?? '').toUpperCase()
    const provider = String(payload.source ?? payload.entityRef?.provider ?? '').toUpperCase()
    if (!['GAME', 'VN', 'AVN'].includes(domain) && provider !== 'OMNILIST') return null
    const id = payload.catalogEntityId ?? payload.entityRef?.externalId ?? payload.externalId ?? payload.sourceId ?? payload.subjectId ?? payload.mediaId ?? payload.id
    // A public OmniList ID also identifies non-game titles in favorites and threads.
    if (provider === 'OMNILIST' && !payload.catalogEntityId &&
        ['ANIME','MANGA','MOVIE','TV','BOOK'].includes(domain) && /^[a-f0-9]{24}$/i.test(id)) {
        const kinds = domain === 'MANGA' ? require('../utils/readingTitle').comics : [domain]
        if (await Entity.exists({_id:id,kind:{$in:kinds},provisionalOwner:null,mergedInto:null})) return null
        throw new GameError('Title not found',404,'not_found')
    }
    const resolve = write ? requireCurrentGame : requireGame
    if (provider === 'OMNILIST' || payload.catalogEntityId) return resolve(id)
    const identity = sourceIdentity(provider, String(id ?? ''))
    const source = await Source.findOne({source: identity.source, externalId: identity.externalId})
    if (!source) throw new GameError('Import this source before using it in your library or discussions', 404, 'not_found')
    return resolve(source.entityId)
}
module.exports = {coverPath, browseVndb, Entity, Source, Job, writeEnrolledGame, fetchSource, snapshotPatch, saveGameSnapshot, refreshGamePage, materializeSource, importGame, requireGame, requireCurrentGame, summarize, gameDetail, enqueueRefresh, attachSource, searchVndb, cachedVndb, resolveGamePayload, enabledGameProviders, rememberGameEvidence, readGameEvidence, cachedF95Titles, pageCover, repairGameImage}
