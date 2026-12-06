const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const {Reference} = require('../models/companion')
const {canonicalEntityRef, entityRefFromPayload} = require('../utils/entityRef')
const {sourceIdentity} = require('../utils/gameInput')
const ReadingTitle = require('../utils/readingTitle')
const {ApiError, invalid, gameKinds, kinds, readingKinds} = require('../utils/companionInput')

const gameProviders = ['VNDB', 'F95', 'STEAM', 'ITCHIO']
const titleKey = title => title.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ')
function catalogTitleKeys(kind,title,aliases=[]) {
    const names=[title,...aliases.map(alias=>alias.title)]
    return [...new Set(names.flatMap(value=>ReadingTitle.comics.includes(kind)?[titleKey(value),ReadingTitle.titleKey(value)]:[titleKey(value)]))]
}
const visible = owner => ({provisionalOwner: {$in: [owner, null]}})

function gameSource(ref) {
    if (!gameProviders.includes(ref.provider) || !gameKinds.includes(ref.domain)) return null
    try { return sourceIdentity(ref.provider, ref.externalId) } catch { return null }
}

async function byId(owner, id, session, seen = new Set(), limit = query => query) {
    if (seen.has(String(id)) || seen.size >= 20) throw new ApiError(409, 'identity_conflict', 'Invalid catalog redirect')
    const media = await limit(Entity.findOne({_id: id, ...visible(owner)}).session(session).lean())
    if (!media?.mergedInto) return media
    seen.add(String(id))
    return byId(owner, media.mergedInto, session, seen, limit)
}

async function exact(owner, input, session, shared = false, limit = query => query) {
    const refs = input.externalRefs ?? []
    const ids = new Set()
    if (input.id) {
        const media = await byId(owner, input.id, session, new Set(), limit)
        if (!media) throw new ApiError(404, 'not_found', 'Media identity not found')
        ids.add(String(media._id))
    }
    if (input.localKey && !shared) {
        const existing = await limit(Entity.findOne({provisionalOwner: owner, localKey: input.localKey}).session(session).lean())
        if (existing) ids.add(String(existing._id))
    }
    if (refs.length) {
        const records = await limit(Reference.find({owner: {$in: shared ? [null] : [owner, null]}, key: {$in: refs.map(ref => ref.key)}}).session(session).lean())
        records.forEach(record => ids.add(String(record.mediaId)))
        const queries = refs.map(gameSource).filter(Boolean).map(({source, externalId}) => ({source, externalId}))
        if (queries.length) {
            const sources = await limit(Source.find({$or: queries}).select('entityId').session(session).lean())
            sources.forEach(source => ids.add(String(source.entityId)))
        }
    }
    const resolved = new Map()
    for (const id of ids) {
        const media = await byId(owner, id, session, new Set(), limit)
        if (media) resolved.set(String(media._id), media)
    }
    return [...resolved.values()]
}

async function describeAll(entities, session) {
    if (!entities.length) return new Map()
    const references = new Map(entities.map(media => [String(media._id), []]))
    const refs = await Reference.find({mediaId: {$in: entities.map(media => media._id)}})
        .select('mediaId provider domain externalId').sort({key: 1}).session(session).lean()
    for (const {mediaId, provider, domain, externalId} of refs) references.get(String(mediaId)).push({provider, domain, externalId})
    const games = entities.filter(media => !media.provisionalOwner && gameKinds.includes(media.kind ?? 'GAME'))
    if (games.length) {
        const sources = await Source.find({entityId: {$in: games.map(media => media._id)}})
            .select('entityId source externalId').sort({source: 1, externalId: 1}).session(session).lean()
        for (const {entityId, source, externalId} of sources) {
            references.get(String(entityId)).push({provider: source, domain: 'GAME', externalId})
        }
    }
    return new Map(entities.map(media => [String(media._id), {
        id: String(media._id), kind: media.kind ?? 'GAME', title: media.overrides?.title || media.title,
        provisional: Boolean(media.provisionalOwner), revision: media.identityRevision ?? 0,
        aliases: (media.aliases ?? []).map(({title, language}) => ({title, language})),
        ...(media.developer && {developer: media.developer}),
        classifications: media.classifications ?? [],
        externalRefs: references.get(String(media._id)),
        publication: {status: 'unknown', seasonBreaks: [], hiatuses: [], officialSources: [], ...media.publication},
    }]))
}

async function serialize(media, session) {
    return (await describeAll([media], session)).get(String(media._id))
}

function conflict(matches) {
    throw new ApiError(409, 'identity_conflict', 'References resolve to different media identities', {
        mediaIds: matches.map(media => String(media._id)).sort(),
    })
}

async function attach(media, refs, session) {
    const owner = media.provisionalOwner ?? null
    for (const ref of refs) {
        if (!owner && gameSource(ref)) {
            const {source, externalId} = gameSource(ref)
            if (!await Source.exists({source, externalId, entityId: media._id}).session(session)) {
                throw new ApiError(409, 'game_source_required', 'Link this game provider through the game catalog')
            }
            continue
        }
        await Reference.updateOne({owner, key: ref.key, mediaId: media._id}, {$setOnInsert: ref}, {upsert: true, session})
    }
}

async function create(owner, input, session, {legacyListItemId} = {}) {
    if (!input.kind || !input.title) invalid('identity kind or title')
    if (!input.shared && !input.localKey && !input.externalRefs?.length && !legacyListItemId) invalid('localKey for a title without external references')
    if ((input.publication?.officialSources || input.publication?.references) && !input.shared) invalid('publication links on a provisional identity')
    if (input.shared && input.localKey) invalid('localKey on a shared identity')
    const [media] = await Entity.create([{
        kind: input.kind, title: input.title, aliases: input.aliases, developer: input.developer,
        ...(input.shared && gameKinds.includes(input.kind) && !input.externalRefs?.length && {overrides: {title: input.title}}),
        classifications: ['VN', 'AVN'].includes(input.kind) ? [input.kind] : [],
        adult: input.kind === 'AVN' ? 'adult' : 'unknown',
        titleKeys: catalogTitleKeys(input.kind,input.title,input.aliases),
        provisionalOwner: input.shared ? undefined : owner,
        localKey: input.localKey, legacyListItemId, publication: input.publication, identityRevision: 1,
    }], {session})
    await attach(media, input.externalRefs ?? [], session)
    return media.toObject()
}

async function importIdentity(owner, input, session) {
    if (input.shared !== undefined || input.publication !== undefined) invalid('catalog fields in an import')
    const matches = await exact(owner, input, session)
    if (matches.length > 1) conflict(matches)
    if (!matches.length) return create(owner, input, session)
    const media = matches[0]
    const comics = readingKinds.filter(kind => kind !== 'BOOK')
    if (input.kind && input.kind !== media.kind && ![gameKinds, comics].some(group => group.includes(input.kind) && group.includes(media.kind))) {
        throw new ApiError(409, 'kind_conflict', 'Media kind differs from the matched identity', {mediaId: String(media._id)})
    }
    if (input.externalRefs?.length) {
        const known = (await serialize(media, session)).externalRefs.map(ref => canonicalEntityRef(ref).key)
        if (input.externalRefs.some(ref => !known.includes(ref.key))) {
            throw new ApiError(409, 'unlinked_reference', 'Attach additional external references in a catalog mutation', {mediaId: String(media._id)})
        }
    }
    return media
}

async function saveIdentity(owner, role, input, baseRevision, session) {
    if (input.id) {
        const media = await byId(owner, input.id, session)
        if (!media || String(media._id) !== input.id) throw new ApiError(404, 'not_found', 'Media identity not found')
        if (!media.provisionalOwner && role !== 'ADMIN') throw new ApiError(403, 'forbidden', 'Shared catalog changes require an administrator')
        if (input.shared !== undefined || input.localKey !== undefined || (!media.provisionalOwner && input.kind !== undefined)) {
            invalid('immutable identity fields')
        }
        if ((input.publication?.officialSources || input.publication?.references) && media.provisionalOwner) invalid('publication links on a provisional identity')
        if ((media.identityRevision ?? 0) !== baseRevision) throw new ApiError(409, 'revision_conflict', 'Media identity has changed', {mediaId: input.id})
        const other = (await exact(owner, {externalRefs: input.externalRefs}, session, !media.provisionalOwner))
            .filter(match => String(match._id) !== input.id)
        if (other.length) conflict([media, ...other])
        const title = input.title ?? media.overrides?.title ?? media.title
        const aliases = input.aliases ?? media.aliases ?? []
        const {publication, identityRevision} = media
        const patch = {title, aliases, titleKeys: catalogTitleKeys(input.kind??media.kind,title,aliases),
            identityRevision: (identityRevision ?? 0) + 1}
        if (input.developer !== undefined) patch.developer = input.developer
        if (input.kind) {
            patch.kind = input.kind
            patch.classifications = ['VN', 'AVN'].includes(input.kind) ? [input.kind] : []
        }
        if (media.overrides?.title && input.title) patch['overrides.title'] = title
        if (input.publication) patch.publication = {...publication, ...input.publication}
        await Entity.updateOne({_id: media._id}, {$set: patch}, {session})
        await attach(media, input.externalRefs ?? [], session)
        return byId(owner, media._id, session)
    }
    if (baseRevision !== 0) invalid('baseRevision for a new identity')
    if (input.shared && role !== 'ADMIN') throw new ApiError(403, 'forbidden', 'Shared catalog changes require an administrator')
    const matches = await exact(owner, input, session, input.shared)
    if (matches.length) conflict(matches)
    return create(owner, input, session)
}

async function match(owner, input) {
    if (input.shared !== undefined || input.publication !== undefined || input.aliases !== undefined || input.developer !== undefined) invalid('identity match fields')
    if (input.title && !input.kind) invalid('kind for a title match')
    if (!input.id && !input.localKey && !input.externalRefs?.length && !input.title) invalid('identity match')
    const matches = await exact(owner, input, null)
    let candidates = []
    if (!matches.length && input.title) {
        const kindFilters = [{kind: input.kind}]
        if (input.kind === 'GAME') kindFilters.push({kind: null}, {kind: 'VN'}, {kind: 'AVN'})
        if (['VN', 'AVN'].includes(input.kind)) kindFilters.push({kind: {$in: ['GAME', null]}, classifications: input.kind})
        const escaped = input.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        candidates = await Entity.find({...visible(owner), mergedInto: null, $and: [
            {$or: kindFilters}, {$or: [{titleKeys: titleKey(input.title)}, {title: {$regex: `^${escaped}$`, $options: 'i'}}]},
        ]}).limit(21).sort('_id').lean()
    }
    const results = matches.length ? matches : candidates.slice(0, 20)
    return {
        outcome: matches.length > 1 ? 'conflict' : matches.length === 1 ? 'exact' : candidates.length ? 'candidates' : 'unmatched',
        matches: [...(await describeAll(results, null)).values()],
        truncated: candidates.length > 20,
    }
}

async function forLegacy(owner, item, session) {
    const stored = item.catalogEntityId ?? item.mediaIdentityId
    if (stored) {
        const existing = await byId(owner, stored, session)
        if (existing) return existing
    }
    const kind = kinds.includes(item.mediaType) ? item.mediaType : 'ANIME'
    const ref = entityRefFromPayload(item)
    const refs = ref && ref.provider !== 'OMNILIST' && /^[A-Z][A-Z0-9_-]{0,31}$/.test(ref.provider)
        && kinds.includes(ref.domain) && ref.externalId.length <= 180 ? [canonicalEntityRef(ref)] : []
    const matches = await exact(owner, {externalRefs: refs}, session)
    if (matches.length === 1) return matches[0]
    // Preserve unmapped and ambiguous legacy rows under their own identities.
    const legacy = await Entity.findOne({provisionalOwner: owner, legacyListItemId: item._id}).session(session).lean()
    return legacy ?? create(owner, {kind, title: String(item.title || 'Untitled').slice(0, 500),
        externalRefs: matches.length ? [] : refs}, session, {legacyListItemId: item._id})
}

// Public reading candidates are suggestions, never exact identities. Do not route this
// through owner-visible search: even the owner's private titles are not catalog editions.
async function matchPublicReading(title, session = null) {
    const escaped = title.replace(/[.*+?^$\{\}()|[\]\\]/g, '\\$&')
    const matches = await Entity.find({kind: {$in: readingKinds}, provisionalOwner: null, mergedInto: null, $or: [
        {titleKeys: titleKey(title)}, {title: {$regex: '^' + escaped + '$', $options: 'i'}},
    ]}).sort('_id').limit(21).maxTimeMS(1000).session(session).lean()
    return {outcome: matches.length ? 'candidates' : 'unmatched',
        matches: [...(await describeAll(matches.slice(0, 20), session)).values()],
        truncated: matches.length > 20}
}
async function searchSharedComics(title, session) {
    const matches = await Entity.find({kind:{$in:ReadingTitle.comics},provisionalOwner:null,mergedInto:null,
        titleKeys:{$in:[titleKey(title),ReadingTitle.titleKey(title)]}})
        .sort('_id').limit(21).maxTimeMS(1500).session(session).lean()
    return {matches:[...(await describeAll(matches.slice(0,20),session)).values()],truncated:matches.length>20}
}

// A caller may use this only with a record resolved by a server connector.
async function ensureProviderReading(input,session) {
    const existing=await exact(null,{externalRefs:input.externalRefs},session,true)
    if (existing.length>1) conflict(existing)
    if (existing.length===1) return existing[0]
    return create(null,{...input,shared:true},session)
}

module.exports = {byId, exact, serialize, describeAll, importIdentity, saveIdentity, match, matchPublicReading, searchSharedComics, ensureProviderReading, forLegacy}
