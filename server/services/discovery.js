const {Observation, Import} = require('../models/discovery')
const {Entity, Source, importGame, materializeSource, requireGame, enqueueRefresh} = require('./gameCatalog')
const {workTracking} = require('./companion')
const Item = require('../models/mediaListItem')
const {GameHistory} = require('../models/companion')
const {GameError, gameRef, gameStatuses, objectId, sourceIdentity, sourceIdOnly} = require('../utils/gameInput')
const {parseDiscovery, hash, titleKey, proposedTierScore} = require('../utils/discoveryInput')
const {releaseSummary} = require('../utils/discoveryStatus')

async function getDraft(user, id) {
    const draft = await Import.findOne({_id: objectId(id), user}).lean()
    if (!draft) throw new GameError('Import not found', 404)
    return draft
}
async function candidates(rows, user) {
    const suggestions = rows.some(row=>!row.error && row.kind==='installed' && !row.identity)
    const f95Ids = rows.filter(row=>row.identity?.source==='F95').map(row=>row.identity.externalId)
    const itchIds = rows.filter(row => row.identity?.source === 'ITCHIO').map(row => row.identity.externalId)
    const [sources, itchSources, observations] = await Promise.all([
        Source.find({source: 'F95', ...(!suggestions && {externalId:{$in:f95Ids}})}).select('source externalId entityId').lean(),
        itchIds.length ? Source.find({source: 'ITCHIO', externalId: {$in: itchIds}}).select('source externalId entityId').lean() : [],
        Observation.find({user}).select('key decision state threadId entityId rejectedEntities'+(suggestions?' provenance':'')).lean(),
    ])
    const entities = suggestions ? await Entity.find({_id: {$in: sources.map(s => s.entityId)}, mergedInto: {$exists: false}})
        .select('title overrides.title').lean() : []
    const sourceById = new Map([...sources, ...itchSources].map(source => [`${source.source}:${source.externalId}`, source]))
    const existingByKey = new Map(observations.map(record => [record.key, record]))
    // Incoming source records are useful before either file has been applied.
    const byId = new Map()
    for (const source of sources) {
        const key = String(source.entityId)
        if (!byId.has(key)) byId.set(key, source.externalId)
    }
    const titles = !suggestions ? [] : [...entities.map(e => ({entityId: String(e._id), title: e.overrides?.title || e.title,
        threadId: byId.get(String(e._id))})),
        ...observations.filter(o => o.entityId && o.threadId).flatMap(o => o.provenance.flatMap(p => (
            [p.record.title, ...(Array.isArray(p.record.aliases) ? p.record.aliases : [])]
                .map(title => ({title, entityId: String(o.entityId), threadId: o.threadId}))
        ))),
        ...rows.filter(r => r.identity?.source === 'F95').map(r => ({title: r.title, threadId: r.identity.externalId}))]
    const byTitle = new Map()
    for (const item of titles) {
        const key = titleKey(item.title)
        if (key.length < 4) continue
        if (!byTitle.has(key)) byTitle.set(key,new Map())
        byTitle.get(key).set(item.threadId,item)
    }
    return rows.map(row => {
        if (row.error) return row
        const existing = existingByKey.get(row.key)
        const exact = row.identity && sourceById.get(`${row.identity.source}:${row.identity.externalId}`)
        const matches = row.kind === 'installed' && !row.identity && byTitle.get(titleKey(row.title))
        const unique = !matches ? [] : [...matches.values()]
            .filter(t => !existing?.rejectedEntities?.includes(t.entityId || `F95:${t.threadId}`))
        return {...row, exactEntityId: exact?.entityId ?? null,
            proposedScore: proposedTierScore(row.evidence?.record?.personalTier),
            existing: existing ? {id: existing._id, decision: existing.decision, state: existing.state, entityId: existing.entityId} : null,
            candidates: row.kind === 'installed' && !row.identity ? unique.map(t => ({...t, confidence: 'review', reason: 'Normalized title only; verify source and installation'})) : []}
    })
}
async function preview(user, input) {
    const rows = parseDiscovery(input)
    const digest = hash(rows)
    let draft
    try { draft = await Import.findOneAndUpdate({user, digest}, {$setOnInsert: {rows}}, {upsert: true, new: true}) }
    catch (error) { if (error.code !== 11000) throw error; draft = await Import.findOne({user, digest}) }
    return describe(user, draft._id)
}
async function describe(user, id) {
    const draft = await getDraft(user, id)
    const rows = await candidates(draft.rows, user)
    return {id: draft._id, applied: draft.applied, counts: {records: rows.length, invalid: rows.filter(r => r.error).length,
        duplicateRows: rows.filter(r => r.duplicate).length, existing: rows.filter(r => r.existing).length,
        unique: new Set(rows.filter(r => !r.error).map(r => r.key)).size,
        unresolved: rows.filter(r => !r.error && r.kind === 'installed' && !r.identity && !['manual', 'source'].includes(r.existing?.decision)).length}, rows}
}
async function apply(user, id) {
    const draft = await getDraft(user, id)
    let providerBudget = 3
    // Every operation is replayable. No lock expiry can cause lost or destructive writes.
    for (const row of draft.rows) {
        if (row.error || draft.applied.includes(row.index)) continue
        let entityId
        if (row.identity) {
            const source = row.origin === 'browser' ? sourceIdentity(row.identity.source, row.identity.externalId) : row.identity
            if (source.source === 'F95' && providerBudget > 0 && process.env.F95_PROVIDER && process.env.F95_PROVIDER !== 'disabled' &&
                !await Source.exists({source:source.source,externalId:source.externalId})) {
                providerBudget--
                entityId = (await importGame(source.source,source.externalId,user,{title:row.title})).id
            } else entityId = await materializeSource(source, null, user, {title:row.title})
            await Entity.updateOne({_id: entityId, title: `${row.identity.source} ${row.identity.externalId}`}, {$set: {title: row.title}})
        }
        const query = {user, key: row.key}
        const initial = {title: row.title, path: row.path, provider: row.identity?.source, providerId: row.identity?.externalId,
            threadId: row.identity?.source === 'F95' ? row.identity.externalId : undefined,
            kind: row.kind, origin: row.origin, state: row.kind, entityId, decision: entityId ? 'source' : 'unresolved',
            personal: row.evidence.record}
        try { await Observation.updateOne(query, {$setOnInsert: initial}, {upsert: true, runValidators: true}) }
        catch (error) { if (error.code !== 11000) throw error }
        // A private Browser interest can precede an explicit Website import.
        // Only independently fetched data can attach a new identity to it.
        if (entityId && row.origin === 'browser' && await Source.exists({entityId,
            source:row.identity.source,externalId:row.identity.externalId,lastSuccessAt:{$ne:null},'metadata.title':{$type:'string',$ne:''}})) {
            await Observation.updateOne({...query,origin:'browser',decision:'unresolved',entityId:null,
                state:{$ne:'ignored'},rejectedEntities:{$ne:String(entityId)}},
                {$set:{entityId,decision:'source'},$inc:{revision:1}})
        }
        // Raw snapshots preserve version changes and conflicting personal information.
        await Observation.updateOne({...query, 'provenance.digest': {$ne: row.evidence.digest}}, {$push: {provenance: {...row.evidence, importedAt: new Date()}}})
        await Import.updateOne({_id: draft._id, user}, {$addToSet: {applied: row.index}})
    }
    return describe(user, id)
}
async function list(user) {
    const records = await Observation.find({user}).sort({createdAt: -1, _id: 1}).lean()
    const ids = [...new Set(records.map(r => r.entityId && String(r.entityId)).filter(Boolean))]
    const sources = await Source.find({entityId: {$in: ids}}).lean()
    const games = await Entity.find({_id: {$in: ids}}).select('publication').lean()
    const library = await Item.find({user, catalogEntityId: {$in: ids}}).select('+notes +installedVersion +savedVersion +playedVersion +companion').lean()
    const plays = library.length ? await GameHistory.aggregate([
        {$match:{owner:library[0].user,trackingId:{$in:library.map(item=>item._id)},'event.kind':'played'}},
        {$sort:{'event.occurredAt':-1,_id:-1}},
        {$group:{_id:'$trackingId',event:{$first:'$event'}}},
    ]) : []
    const played = new Map(plays.map(row=>[String(row._id),row.event]))
    const unresolved = records.filter(r => r.kind === 'installed' && ['unresolved','rejected'].includes(r.decision))
    const proposed = new Map(unresolved.length ? (await candidates(unresolved.map(r => ({key:r.key,title:r.title,kind:r.kind})),user))
        .map(row=>[row.key,row.candidates]) : [])
    const itemByGame = new Map(library.map(item => [String(item.catalogEntityId), item]))
    const entities = new Map(games.map(game => [String(game._id), game]))
    const sourcesByGame = new Map()
    for (const source of sources) {
        const id = String(source.entityId)
        if (!sourcesByGame.has(id)) sourcesByGame.set(id, [])
        sourcesByGame.get(id).push(source)
    }
    return records.map(r => {
        const id = String(r.entityId)
        const item = itemByGame.get(id)
        const {releases, ...summary} = releaseSummary(r, entities.get(id), item, sourcesByGame.get(id) ?? [], played.get(String(item?._id)))
        const {companion, ...visibleLibrary} = item ?? {}
        return {...r, ...summary, provider: r.provider ?? (r.threadId ? 'F95' : null), providerId: r.providerId ?? r.threadId ?? null,
            sources: releases,
            candidates: proposed.get(r.key) ?? [],
            library: item ? visibleLibrary : null}
    })
}
async function reconcile(user, id, body) {
    const record = await Observation.findOne({_id: objectId(id), user}).lean()
    if (!record) throw new GameError('Observation not found', 404)
    if (body.revision !== record.revision) throw new GameError('Record changed; reload before saving', 409)
    const patch = {}
    if (body.action === 'match') {
        // An explicit human action can replace a previous decision; imports never can.
        let entityId = body.entityId
        if (!entityId && (body.providerId !== undefined || body.threadId)) {
            const provider = body.provider ?? 'F95'
            if (!['F95', 'ITCHIO'].includes(provider)) throw new GameError('Invalid Discovery source provider')
            const identity = record.origin === 'browser' || body.providerId !== undefined
                ? sourceIdOnly(provider, body.providerId ?? body.threadId)
                : sourceIdentity('F95', String(body.threadId))
            entityId = await materializeSource(identity, null, user)
        }
        const game = await requireGame(entityId)
        patch.entityId = game._id; patch.decision = 'manual'
    } else if (body.action === 'reject') {
        if (!body.entityId) throw new GameError('Select a candidate to reject')
        await requireGame(body.entityId)
        patch.rejectedEntities = [...new Set([...record.rejectedEntities, objectId(body.entityId)])]
        if (!record.entityId) patch.decision = 'rejected'
    } else if (body.action === 'review') {
        if (typeof body.reviewed !== 'boolean') throw new GameError('Use a boolean review value')
        patch.reviewedAt = body.reviewed ? new Date() : null
    } else if (body.action === 'ownership') {
        if (!['unknown', 'owned', 'not_owned'].includes(body.value)) throw new GameError('Invalid ownership')
        patch.ownership = body.value
    } else if (body.action === 'installation') {
        if (!['unknown', 'installed', 'not_installed'].includes(body.value)) throw new GameError('Invalid installation status')
        patch.installation = body.value
    } else if (body.action === 'state') {
        if (!['discovered', 'watchlist', 'installed', 'ignored'].includes(body.state)) throw new GameError('Invalid discovery state')
        if (body.state === 'installed' && !record.path) throw new GameError('No installation path recorded')
        patch.state = body.state
    } else throw new GameError('Invalid reconciliation action')
    const saved = await Observation.findOneAndUpdate({_id: record._id, user, revision: record.revision}, {$set: patch, $inc: {revision: 1}}, {new: true})
    if (!saved) throw new GameError('Record changed; reload before saving', 409)
    return saved
}
async function trackedGame(user, id) {
    const record = await Observation.findOne({_id: objectId(id), user}).lean()
    if (!record) throw new GameError('Observation not found', 404)
    if (!record.entityId) throw new GameError('Match a source before adding to the library')
    const game = await requireGame(record.entityId)
    const raw = record.personal ?? {}
    const status = gameStatuses.includes(raw.status) ? raw.status : 'planning'
    // Do not map an external score into a different rating scale. Original score/tier stay visible.
    const defaults = {title: game.overrides?.title || game.title, source: 'OMNILIST', mediaType: 'GAME',
        externalId: String(game._id), sourceId: String(game._id), entityRef: gameRef(game._id), status,
        rating: 0, progress: 0, progressTotal: 100, totalEpisodes: 100, progressUnit: 'percent', notes: typeof raw.notes === 'string' ? raw.notes.slice(0, 10000) : ''}
    return {filter: {user, catalogEntityId: game._id}, defaults}
}
async function promote(user, id) {
    const {filter, defaults} = await trackedGame(user, id)
    const binding = await workTracking(user,String(filter.catalogEntityId),{baseRevision:0,patch:{status:defaults.status,
        notes:defaults.notes}}, {game:true,keepExisting:true})
    return {message:'Library entry saved; existing personal fields preserved',binding}
}
async function follow(user, id, followed) {
    if (typeof followed !== 'boolean') throw new GameError('Use a boolean follow value')
    const {filter, defaults} = await trackedGame(user, id)
    const patch = {$set: {'companion.following': followed}}
    if (followed) patch.$setOnInsert = {...defaults, companionPrivate: true}
    try { await Item.updateOne(filter, patch, {upsert: followed, runValidators: true}) }
    catch (error) {
        if (error.code !== 11000) throw error
        await Item.updateOne(filter, {$set: patch.$set}, {runValidators: true})
    }
    return {followed}
}
async function check(user, id) {
    const record = await Observation.findOne({_id: objectId(id), user}).lean()
    if (!record?.entityId) throw new GameError('Match a source before checking updates')
    const sources = await Source.find({entityId: record.entityId})
    const jobs = (await Promise.all(sources.map(s => enqueueRefresh(s, true)))).filter(Boolean)
    return {queued: jobs.length, message: jobs.length ? 'Update checks queued through the configured connector' : 'No approved source connector configured; saved metadata is unchanged'}
}
module.exports = {preview, describe, apply, list, reconcile, promote, follow, check}
