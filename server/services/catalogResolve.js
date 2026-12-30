const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const {credits:installationCredits} = require('./installationEvidence')
const {verifiedGameSource} = require('./gamePageDetails')
const Catalog = require('./companionCatalog')
const {canonicalEntityRef} = require('../utils/entityRef')
const {GameError, sourceIdOnly, discoveryText} = require('../utils/gameInput')
const {ApiError, array, gameKinds, invalid, key, shape} = require('../utils/companionInput')
const {publicText} = require('../utils/readingTitle')
const {enabledGameProviders, fetchSource, rememberGameEvidence, readGameEvidence, searchVndb} = require('./gameCatalog')

const MAX_ITEMS = 25
const POOL_LIMIT = 24
const RESULT_LIMIT = 8
const QUERY_LIMIT_MS = 400
const REQUEST_LIMIT_MS = 4000
const providers = new Set(['F95', 'VNDB', 'ITCHIO', 'STEAM', 'IGDB'])

function parseItems(body) {
    shape(body, ['items','allowProviders'], 'catalog resolution request')
    if (body.allowProviders !== undefined && typeof body.allowProviders !== 'boolean') invalid('provider lookup consent')
    const seen = new Set()
    const items = array(body.items, MAX_ITEMS, raw => {
        shape(raw, ['key', 'provider', 'providerId', 'title', 'developer'], 'catalog resolution item')
        const browserItchKey = typeof raw.key === 'string' && raw.key.startsWith('game:itch:') && raw.key.includes('/')
        let inputKey = raw.key
        if (browserItchKey) {
            try {
                if (`game:itch:${sourceIdOnly('ITCHIO', raw.key.slice(10)).externalId}` !== raw.key) invalid('key')
            } catch { invalid('key') }
        } else inputKey = key(raw.key)
        const input = {key: inputKey}
        if (seen.has(input.key)) invalid('duplicate item key')
        seen.add(input.key)
        if (raw.provider !== undefined || raw.providerId !== undefined) {
            const name = typeof raw.provider === 'string' ? raw.provider.toUpperCase() : ''
            const provider = name === 'ITCH' ? 'ITCHIO' : name
            if (!providers.has(provider)) invalid('provider')
            try {
                const {source, externalId} = sourceIdOnly(provider, raw.providerId)
                input.reference = canonicalEntityRef({provider: source, domain: 'GAME', externalId})
            } catch { invalid('provider ID') }
        }
        for (const field of ['title', 'developer']) if (raw[field] !== undefined) {
            try { input[field] = discoveryText(raw[field], field, field === 'title' ? 200 : 160) } catch { invalid(field) }
            if (!normalize(input[field])) invalid(field)
        }
        if (!input.reference && !input.title) invalid('catalog identity hint')
        return input
    }, 'catalog resolution items')
    if (!items.length) invalid('catalog resolution items')
    if (body.allowProviders && items.length !== 1) invalid('one game for explicit provider lookup')
    return items
}

function normalize(text) {
    if (typeof text !== 'string') return ''
    return (text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(' ')
}

function variants(title) {
    // A simple trailing s gives the reviewer useful nearby candidates without establishing identity.
    const words = title.split(' ')
    const last = words.pop()
    if (!/^[a-z]{4,}$/.test(last) || /ss$/.test(last)) return [title]
    const alternative = [...words, last.endsWith('s') ? last.slice(0, -1) : last + 's'].join(' ')
    return [title, alternative]
}

const aliasTitles = values => Array.isArray(values) ? values.map(value => typeof value === 'string' ? value : value?.title) : []
const game = media => gameKinds.includes(media.kind ?? 'GAME')
function catalogText(value, name, max) {
    if (typeof value !== 'string') return undefined
    try { return discoveryText(value, name, max) } catch { return undefined }
}

function summary(media, developer, reasons) {
    const title = catalogText(media.overrides?.title, 'title', 500) ?? catalogText(media.title, 'title', 500)
    developer = catalogText(developer, 'developer', 160)
    return {omniListId: String(media._id), ...(title && {title}), ...(developer && {developer}), reasons}
}

function within(deadline, query) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new ApiError(503, 'resolution_busy', 'Catalog resolution timed out. Retry with fewer items.')
    return query.maxTimeMS(Math.min(remaining, QUERY_LIMIT_MS))
}

async function titleCandidates(owner, input, deadline) {
    const title = normalize(input.title)
    const names = variants(title)
    const separator = '[^\\p{L}\\p{N}]'
    const expressions = names.map(name => `^${separator}*${name.split(' ').join(`${separator}+`)}${separator}*$`)
    const matching = fields => fields.flatMap(field => expressions.map(expression => ({[field]: {$regex: expression, $options: 'i'}})))
    const visible = {provisionalOwner: {$in: [owner, null]}, mergedInto: null, kind: {$in: [...gameKinds, null]}}
    const projection = 'entityId source externalId url lastSuccessAt previousTitles metadata.title metadata.aliases metadata.developer metadata.threadId metadata.threadUrl metadata.historical'
    const [local, snapshots] = await Promise.all([
        within(deadline, Entity.find({...visible, $or: [
            {titleKeys: {$in: [...names, input.title.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ')]}},
            ...matching(['title', 'aliases.title', 'overrides.title', 'installEvidence.title']),
        ]}).select('+installEvidence').sort('_id').limit(POOL_LIMIT).lean()),
        within(deadline, Source.find({$or: matching(['metadata.title', 'metadata.aliases', 'previousTitles'])})
            .select(projection).sort('_id').limit(POOL_LIMIT).lean()),
    ])
    const games = new Map(local.map(media => [String(media._id), media]))
    const missing = [...new Set(snapshots.map(source => String(source.entityId)).filter(id => !games.has(id)))]
    if (missing.length) {
        const others = await within(deadline, Entity.find({...visible, _id: {$in: missing}}).lean())
        for (const media of others) games.set(String(media._id), media)
    }
    if (!games.size) return []
    const evidence = await within(deadline, Source.find({entityId: {$in: [...games.keys()]}})
        .select(projection).sort('_id').limit(POOL_LIMIT * 8).lean())
    evidence.push(...snapshots)
    const byGame = new Map()
    for (const entry of evidence) {
        const id = String(entry.entityId)
        if (!byGame.has(id)) byGame.set(id, [])
        byGame.get(id).push(entry.metadata ?? {})
        if (entry.previousTitles?.length && verifiedGameSource(entry)) byGame.get(id).push({aliases:entry.previousTitles})
    }
    const developer = normalize(input.developer)
    const ranked = []
    for (const [id, media] of games) {
        const metadata = byGame.get(id) ?? []
        const sources=evidence.filter(s=>String(s.entityId)===id)
        const unique=[...new Map(sources.map(s=>[String(s._id),s])).values()]
        const learned=installationCredits(media,unique,owner)
        const aliases = [...learned.map(e=>e.title).filter(Boolean),...aliasTitles(media.aliases), ...metadata.flatMap(source => [source.title, ...aliasTitles(source.aliases)])].map(normalize)
        const ownTitles = [media.title, media.overrides?.title].map(normalize)
        let reason, score
        if (ownTitles.includes(title)) { reason = 'title'; score = 20 }
        else if (aliases.includes(title)) { reason = 'alias'; score = 16 }
        else if ([...ownTitles, ...aliases].some(name => names.includes(name))) { reason = 'title_variant'; score = 10 }
        else continue
        const developers = [media.developer, ...metadata.map(source => source.developer)].filter(Boolean)
        for (const e of learned) {
            if (e.developer && normalize(e.title || media.title)===title) developers.push(e.developer)
        }
        const matched = developer && developers.find(name => normalize(name) === developer)
        const reasons = matched ? [reason, 'developer'] : [reason]
        // A developer match ranks higher. Titles and aliases always remain candidates.
        ranked.push({score: score + (matched ? 15 : 0), candidate: summary(media, matched || developers[0], reasons)})
    }
    return ranked.sort((a, b) => b.score - a.score || a.candidate.omniListId.localeCompare(b.candidate.omniListId))
        .slice(0, RESULT_LIMIT).map(entry => entry.candidate)
}

async function lookupProvider({reference,title}) {
    const enabled = enabledGameProviders()
    const provider = reference?.provider ?? 'VNDB'
    if (!enabled.has(provider)) {
        return {provider,state:'not-configured',candidates:[],
            ...(!reference && {reason:'title-search-unavailable'})}
    }
    const term = reference ? undefined : publicText(title,200)
    try {
        let results, more
        if (reference) {
            const {externalId} = reference
            const result = await readGameEvidence(provider,externalId) ?? await fetchSource(sourceIdOnly(provider,externalId))
            results = [{...result,externalId}]
        } else {
            ({results,more} = await searchVndb(term,1))
        }
        await rememberGameEvidence(provider,results)
        return {provider,state:!reference && more !== false ? 'incomplete' : results.length ? 'candidates' : 'no-match',
            candidates:results.map(({externalId,metadata}) => ({
                externalId,title:metadata.title,
                ...(metadata.aliases?.length && {aliases:metadata.aliases}),
                ...(metadata.developer && {developer:metadata.developer}),
            }))}
    } catch (error) {
        if (!(error instanceof GameError)) throw error
        const state = {not_found:'no-match',auth_required:'authentication-required',
            provider_forbidden:'blocked',rate_limited:'rate-limited',schema_mismatch:'malformed'}[error.code] ?? 'unavailable'
        return {provider,state,candidates:[],
            ...(Number.isFinite(error.retryAfter) && {retryAt:new Date(Date.now() + error.retryAfter * 1000)})}
    }
}

async function resolve(owner, body) {
    const inputs = parseItems(body)
    const items = []
    const deadline = Date.now() + REQUEST_LIMIT_MS
    for (const input of inputs) {
        if (deadline <= Date.now()) throw new ApiError(503, 'resolution_busy', 'Catalog resolution timed out. Retry with fewer items.')
        const exact = input.reference ? (await Catalog.exact(owner, {externalRefs: [input.reference]}, null, false, query => within(deadline, query))).filter(game) : []
        if (exact.length === 1) {
            items.push({key: input.key, state: 'exact', omniListId: String(exact[0]._id)})
            continue
        }
        const candidates = exact.length > 1
            ? exact.map(media => summary(media, media.developer, ['provider_conflict']))
                .sort((a, b) => a.omniListId.localeCompare(b.omniListId)).slice(0, RESULT_LIMIT)
            : input.title ? await titleCandidates(owner, input, deadline) : []
        if (candidates.length) items.push({key:input.key,state:'candidates',candidates})
        else if (body.allowProviders) items.push({key:input.key,state:'provider',lookup:await lookupProvider(input)})
        else items.push({key:input.key,state:'unmatched'})
    }
    return {items}
}

module.exports = {resolve}
