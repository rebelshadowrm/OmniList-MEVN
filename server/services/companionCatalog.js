const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const {Reference} = require('../models/companion')
const {canonicalEntityRef, catalogRef, catalogRefKeys, entityRefFromPayload} = require('../utils/entityRef')
const {sourceIdentity} = require('../utils/gameInput')
const {gameDescriptionProjection,gamePageDetails,gameEvidenceProjection} = require('./gamePageDetails')
const ReadingTitle = require('../utils/readingTitle')
const {ApiError, invalid, gameKinds, kinds, readingKinds} = require('../utils/companionInput')

const gameProviders = ['VNDB', 'F95', 'STEAM', 'IGDB', 'ITCHIO']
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
    const media = await limit(Entity.findOne({_id: id, ...visible(owner)}).select('+workIntakeKey').session(session).lean())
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
        const records = await limit(Reference.find({owner: {$in: shared ? [null] : [owner, null]},
            key: {$in:[...new Set(refs.flatMap(catalogRefKeys))]}}).session(session).lean())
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
    const pages = new Map()
    if (games.length) {
        const sources = await Source.aggregate([
            {$match:{entityId:{$in:games.map(game=>game._id)}}},
            {$project:{entityId:1,source:1,externalId:1,url:1,lastSuccessAt:1,'metadata.title':1,
                'metadata.threadId':1,'metadata.threadUrl':1,previousTitles:1,
                'metadata.description':gameDescriptionProjection('$metadata.description')}},
            {$sort:{source:1,externalId:1}},
        ]).session(session ?? null)
        const byPage = new Map()
        for (const row of sources) {
            const id = String(row.entityId)
            if (!byPage.has(id)) byPage.set(id,[])
            byPage.get(id).push(row)
            references.get(id).push({provider:row.source,domain:'GAME',externalId:row.externalId})
        }
        for (const game of games) {
            const id = String(game._id)
            pages.set(id,gamePageDetails(game,byPage.get(id)))
        }
    }
    return new Map(entities.map(media => [String(media._id), {
        id: String(media._id), kind: media.kind ?? 'GAME',
        title: pages.get(String(media._id))?.title || media.overrides?.title || media.title,
        provisional: Boolean(media.provisionalOwner), revision: media.identityRevision ?? 0,
        ...((pages.has(String(media._id)) || media.workState) && {workState:pages.get(String(media._id))?.workState ?? media.workState}),
        ...(media.metadataSnapshot?.attribution && {metadataSnapshot: {
            attribution: media.metadataSnapshot.attribution,
            ...(media.metadataSnapshot.revision && {revision: media.metadataSnapshot.revision}),
        }}),
        // Mongo omits undefined keys. Emit the same object on every read so a
        // source alias cannot manufacture a new tracking revision on retry.
        aliases: (pages.get(String(media._id))?.aliases ?? media.aliases ?? []).map(({title, language}) =>
            ({title,...(language !== undefined && {language})})),
        ...(media.developer && {developer: media.developer}),
        classifications: media.classifications ?? [],
        externalRefs: [...new Map(references.get(String(media._id)).map(ref => {
            const canonical = catalogRef(ref)
            const {provider,domain,externalId} = canonical
            return [canonical.key,{provider,domain,externalId}]
        })).values()],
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

async function create(owner, input, session, {legacyListItemId, workState, workIntakeKey, snapshot} = {}) {
    if (!input.kind || !input.title) invalid('identity kind or title')
    if (!input.shared && !input.localKey && !input.externalRefs?.length && !legacyListItemId) invalid('localKey for a title without external references')
    if ((input.publication?.officialSources || input.publication?.references) && !input.shared) invalid('publication links on a provisional identity')
    if (input.shared && input.localKey) invalid('localKey on a shared identity')
    const [media] = await Entity.create([{
        kind: input.kind, title: input.title, aliases: input.aliases, developer: input.developer, gameEngine: input.engine,
        vndbLookup:input.vndbLookup,
        ...(input.shared && !workIntakeKey && gameKinds.includes(input.kind) && !input.externalRefs?.length && {overrides: {title: input.title}}),
        classifications: ['VN', 'AVN'].includes(input.kind) ? [input.kind] : [],
        adult: input.kind === 'AVN' ? 'adult' : 'unknown',
        titleKeys: catalogTitleKeys(input.kind,input.title,input.aliases),
        provisionalOwner: input.shared ? undefined : owner,
        localKey: input.localKey, legacyListItemId, publication: input.publication, identityRevision: 1, workState, workIntakeKey, snapshot,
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
        const literal = {$regex: `^${escaped}$`, $options: 'i'}
        const names = [{titleKeys:titleKey(input.title)}, {title:literal}]
        if (gameKinds.includes(input.kind)) {
            const former = await Source.aggregate([
                {$match:{previousTitles:literal}},{$match:{$expr:gameEvidenceProjection().title}},{$group:{_id:'$entityId'}},
            ])
            if (former.length) names.push({_id:{$in:former.map(row=>row._id)}})
        }
        candidates = await Entity.find({...visible(owner), mergedInto: null, $and: [
            {$or: kindFilters}, {$or: names},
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
async function searchSharedComics(titles, session, {includeAllChoices = false} = {}) {
    const terms = Array.isArray(titles) ? titles : [titles]
    const keys = [...new Set(terms.flatMap(title => [titleKey(title),ReadingTitle.titleKey(title)]))]
    const query = Entity.find({kind:{$in:ReadingTitle.comics},provisionalOwner:null,mergedInto:null,
        $or:[{workIntakeKey:{$exists:false}}, {workState:'identified'}],
        titleKeys:{$in:keys}})
        .sort('_id').maxTimeMS(1500).session(session).lean()
    const matches = await (includeAllChoices ? query : query.limit(21))
    const visible = includeAllChoices ? matches : matches.slice(0,20)
    return {matches:[...(await describeAll(visible,session)).values()],truncated:!includeAllChoices && matches.length>20}
}

async function ensureSharedPlaceholder(input, intakeKey, session, vndbLookup) {
    const existing = await Entity.findOne({workIntakeKey:intakeKey}).session(session).lean()
    if (existing) return existing.mergedInto ? byId(null, existing.mergedInto, session) : existing
    const {kind,title,aliases,publication,developer,engine} = input
    return create(null, {kind,title,aliases,publication,developer,engine,vndbLookup,shared:true}, session,
        {workState:'details-under-review', workIntakeKey:intakeKey})
}

// A Desktop key stays private, including after the owner attaches a verified
// source. A retry then follows the redirect to the original tracking entry.
async function ensureInstalledGame(owner, {kind,title,localKey}, session) {
    const [existing] = await exact(owner,{localKey},session)
    if (existing) {
        if (!gameKinds.includes(existing.kind) || existing.provisionalOwner && existing.workState !== 'details-under-review') {
            throw new ApiError(409,'identity_conflict','Review the existing private game.')
        }
        return existing
    }
    return create(owner,{kind,title,localKey},session,{workState:'details-under-review'})
}

async function fenceSharedWork(id, session) {
    const result = await Entity.updateOne({_id:id, provisionalOwner:null, mergedInto:null},
        {$inc:{workWriteFence:1}}, {session, timestamps:false})
    if (!result.matchedCount) throw new ApiError(409, 'concurrent_change', 'The work changed during the save. Retry against the current work.')
}

// A caller may use this only with a record resolved by a server connector.
async function ensureProviderReading(input,session,intake) {
    const store=async media=>{
        await require('./readingPage').store(media._id,input.providerPage,session)
        return media
    }
    // Reuse only a never-edited intake page when this connector identity is new.
    // Attaching its unique provider references and changing the page are transactional.
    if (intake && !((await exact(null,input,session,true)).length) &&
        !await Reference.exists({mediaId:intake.id}).session(session)) {
        const {kind,title,aliases,publication}=input
        const media = await Entity.findOneAndUpdate({_id:intake.id, workIntakeKey:intake.key,
            provisionalOwner:null,mergedInto:null,workState:'details-under-review',identityRevision:1},
            {$set:{kind,title,aliases,titleKeys:catalogTitleKeys(kind,title,aliases),publication,workState:'identified'},
                $inc:{identityRevision:1}}, {new:true,session}).lean()
        if (media) {
            await attach(media,input.externalRefs,session)
            return store(media)
        }
    }
    return store(await ensureSharedWork(input, session, {workState:'identified'}))
}

async function ensureSharedWork(input, session, details = {}) {
    const existing=await exact(null,{externalRefs:input.externalRefs},session,true)
    if (existing.length>1) conflict(existing)
    if (existing.length===1) {
        const media = existing[0]
        if (media.kind !== input.kind && ![ReadingTitle.comics, gameKinds].some(group =>
            group.includes(media.kind) && group.includes(input.kind))) {
            throw new ApiError(409, 'kind_conflict', 'Source identity is attached to a different media kind')
        }
        const refs = input.externalRefs ?? []
        const linked = await Reference.find({owner:null, mediaId:media._id, key:{$in:refs.map(ref => ref.key)}})
            .select('key').session(session).lean()
        const known = new Set(linked.map(ref => ref.key))
        const additional = refs.filter(ref => !known.has(ref.key) && !gameSource(ref))
        const updates = {}
        if (details.snapshot) {
            const snapshot = {...media.snapshot}
            for (const [field,value] of Object.entries(details.snapshot)) {
                if (snapshot[field] == null || snapshot[field] === '' || Array.isArray(snapshot[field]) && !snapshot[field].length) {
                    snapshot[field] = value
                    updates.snapshot = snapshot
                }
            }
            if (media.workState === 'details-under-review' && details.workState === 'identified') {
                updates.workState = 'identified'
            }
            const aliases = new Map((media.aliases ?? []).map(alias => [titleKey(alias.title),alias]))
            const size = aliases.size
            for (const alias of input.aliases ?? []) {
                const key = titleKey(alias.title)
                if (key !== titleKey(media.title) && !aliases.has(key)) aliases.set(key,alias)
            }
            if (aliases.size > size) {
                updates.aliases = [...aliases.values()]
                updates.titleKeys = catalogTitleKeys(media.kind,media.title,updates.aliases)
            }
        }
        if (!additional.length && !Object.keys(updates).length) return media
        if (additional.length) await attach(media, additional, session)
        await Entity.updateOne({_id:media._id}, {$set:updates,$inc:{identityRevision:1}}, {session})
        return byId(null, media._id, session)
    }
    return create(null,{...input,shared:true},session,details)
}

module.exports = {byId, exact, serialize, describeAll, importIdentity, saveIdentity, match, matchPublicReading, searchSharedComics, ensureProviderReading, ensureSharedWork, ensureSharedPlaceholder, ensureInstalledGame, fenceSharedWork, catalogTitleKeys, forLegacy}
