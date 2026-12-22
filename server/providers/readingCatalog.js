'use strict'

const AniList = require('./readingBatchAniList')
const {catalogTitleLimit} = require('../utils/readingTitle')
const providers = Object.freeze({
    KITSU: {name: 'Kitsu', base: 'https://kitsu.io/api/edge', spacing: 2000},
    MANGAUPDATES: {name: 'MangaUpdates', base: 'https://api.mangaupdates.com/v1', spacing: 3000},
    ANILIST: {spacing: 2500},
})
const LIMIT = 5, MAX_RESPONSE = 750_000, MAX_CACHE = 256, MAX_ID_LENGTH = 18
const POSITIVE_TTL = 30 * 60_000, NEGATIVE_TTL = 5 * 60_000
const kinds = new Map([
    ['manga', 'MANGA'], ['manhwa', 'MANHWA'], ['manhua', 'MANHUA'],
    ['oel', 'WEBCOMIC'], ['global manga', 'WEBCOMIC'], ['webcomic', 'WEBCOMIC'], ['webtoon', 'WEBCOMIC'],
    ['novel', 'BOOK'], ['light novel', 'BOOK'],
])
// MangaUpdates uses series type for several regions as well as media formats.
const mangaUpdatesComicRegions = new Set([
    'filipino', 'indonesian', 'thai', 'vietnamese', 'malaysian', 'nordic', 'french', 'spanish',
])
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const list = value => Array.isArray(value) ? value : []
const providerKnown = value => value === 'KITSU' || value === 'MANGAUPDATES'
const normalizedKey = value => value.normalize('NFKC').toLowerCase()
function safeText(value, max = 240) {
    if (typeof value !== 'string' || value.length > max || /[\p{Cc}\p{Cf}<>\\]|:\/\/|www\.|(?:[a-z0-9-]+\.)+[a-z]{2,24}\//iu.test(value)) return ''
    return value.trim().replace(/\s+/gu, ' ')
}
function numericId(value) {
    if (typeof value !== 'string' && !Number.isSafeInteger(value)) return null
    const text = String(value)
    return text.length <= MAX_ID_LENGTH && /^[1-9]\d*$/.test(text) ? text : null
}
function invalid(message) {
    throw Object.assign(new TypeError(message), {status: 400, code: 'invalid_input'})
}
const validateTitle = (input, allowed = providerKnown) => {
    if (!isObject(input) || Object.keys(input).some(key => !['title', 'providers'].includes(key))) {
        invalid('Supply only one public title and its explicitly selected catalog providers.')
    }
    const title = safeText(input.title, 180)
    const normalized = normalizedKey(title)
    if (!title || !/[\p{L}\p{N}]/u.test(title) ||
        /(?:\b[a-z][a-z\d+.-]{1,20}:\/|\bwww\.|[a-z\d.-]+\.[a-z]{2,24}[/#?]|[\\])/i.test(normalized)) {
        invalid('Supply one public series title, not a reader URL or path.')
    }
    const selected = input.providers
    if (!Array.isArray(selected) || !selected.length || selected.length > 2 ||
        new Set(selected).size !== selected.length || selected.some(value => !allowed(value))) {
        invalid('Explicitly select Kitsu, MangaUpdates, or both.')
    }
    return [title, selected]
}
function trimMetadata(text, max) {
    return typeof text === 'string' ? text.trim().slice(0, max) : ''
}
function provenance(provider, recordId, publicUrl, receivedAt) {
    return {provider, externalId: recordId, attribution: {name: providers[provider].name, url: publicUrl},
        retrievedAt: new Date(receivedAt).toISOString(), reason: 'provider_candidate'}
}
function aliases(title, pairs) {
    const seen = new Set([normalizedKey(title)]), kept = []
    for (const [raw, locale] of pairs) {
        const name = safeText(raw, catalogTitleLimit), key = normalizedKey(name)
        if (!name || seen.has(key)) continue
        seen.add(key)
        kept.push({title: name, language: typeof locale === 'string' && /^[a-z]{2,3}(?:[-_][a-z]{2,10})?$/i.test(locale)
            ? locale.replace('_', '-').toLowerCase() : 'und'})
    }
    return kept
}
function uniqueCreators(values) {
    return [...new Map(values.filter(value => value.name).map(value => [
        normalizedKey(value.name) + '|' + normalizedKey(value.role), value,
    ])).values()]
}
function kitsuStaff(row, included) {
    const resources = new Map(list(included).slice(0, 300).filter(value => value && numericId(value.id) &&
        ['mangaStaff', 'mediaStaff', 'people'].includes(value.type)).map(value => [value.type + ':' + value.id, value]))
    return uniqueCreators(list(row.relationships?.staff?.data ?? row.relationships?.mangaStaff?.data).slice(0, 40).flatMap(ref => {
        const staff = resources.get(ref?.type + ':' + ref?.id)
        const person = staff?.relationships?.person?.data
        const found = resources.get(person?.type + ':' + person?.id)
        const name = safeText(found?.attributes?.name, 160)
        return name ? [{name, role: safeText(staff?.attributes?.role, 60) || 'Contributor'}] : []
    }))
}
function normalizeKitsu(row, included, now) {
    const id = numericId(row?.id), a = row?.attributes
    if (!id || row?.type !== 'manga' || !isObject(a)) return null
    const tagged = isObject(a.titles) ? Object.entries(a.titles).map(([lang, title]) => [title, lang]) : []
    const title = safeText(a.canonicalTitle, catalogTitleLimit) || tagged.map(([name]) => safeText(name, catalogTitleLimit)).find(Boolean)
    if (!title) return null
    const format = safeText(a.subtype ?? a.mangaType, 40) || null
    const slug = safeText(a.slug, 180)
    const url = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) ? 'https://kitsu.io/manga/' + slug :
        providers.KITSU.base + '/manga/' + id
    return {...provenance('KITSU', id, url, now), title, format,
        kind: kinds.get(format?.toLowerCase()) ?? null,
        aliases: aliases(title, [...tagged, ...list(a.abbreviatedTitles).map(name => [name, 'und'])]),
        creators: kitsuStaff(row, included), ...(safeText(a.synopsis, 350) && {synopsis:safeText(a.synopsis, 350)}),
        originalLanguage: typeof a.originalLanguage === 'string' && /^[a-z]{2,3}$/i.test(a.originalLanguage) ? a.originalLanguage : null}
}
function mangaUpdatesUrl(value, id) {
    try {
        const url = new URL(value)
        if (url.protocol === 'https:' && ['www.mangaupdates.com', 'mangaupdates.com'].includes(url.host) &&
            !url.username && !url.password && /^\/series\/[a-z0-9]+(?:\/[a-z0-9-]+)?\/?$/i.test(url.pathname)) {
            return url.origin + url.pathname
        }
    } catch { /* A malformed or non-public link is not an outbound destination. */ }
    return providers.MANGAUPDATES.base + '/series/' + id
}
function normalizeMangaUpdates(row, now) {
    const id = numericId(row?.series_id), title = safeText(row?.title, catalogTitleLimit)
    if (!id || !title) return null
    const format = safeText(row.type, 50) || null
    const type = format?.toLowerCase()
    const rawPublishers = list(row.publishers).slice(0, 25).flatMap(p => {
        const name = safeText(p?.publisher_name, 160)
        return name ? [{name, role: safeText(p.type, 50) || 'Publisher'}] : []
    })
    return {...provenance('MANGAUPDATES', id, mangaUpdatesUrl(row.url, id), now), title, format,
        kind: kinds.get(type) ?? (mangaUpdatesComicRegions.has(type) ? 'WEBCOMIC' : null),
        aliases: aliases(title, list(row.associated).map(item => [item?.title, 'und'])),
        creators: uniqueCreators(list(row.authors).map(person =>
            ({name: safeText(person?.name, 160), role: safeText(person?.type ?? person?.role, 60) || 'Contributor'}))),
        publishers: rawPublishers.slice(0, 12), ...(safeText(row.description, 350) && {synopsis:safeText(row.description, 350)})}
}

function searchRequest(provider, title) {
    if (provider === 'KITSU') {
        const url = new URL(providers.KITSU.base + '/manga')
        url.searchParams.set('filter[text]', title)
        url.searchParams.set('page[limit]', String(LIMIT))
        return {url: url.href}
    }
    return {url: providers.MANGAUPDATES.base + '/series/search', body: {search: title, perpage: LIMIT}}
}
function recordRequest(provider, id) {
    if (provider === 'KITSU') {
        const url = new URL(providers.KITSU.base + '/manga/' + id)
        url.searchParams.set('include', 'staff.person')
        return {url: url.href}
    }
    return {url: providers.MANGAUPDATES.base + '/series/' + id}
}
function retrySeconds(value, now, fallback) {
    const secs = typeof value === 'string' && /^\d{1,8}$/.test(value)
        ? Number(value) : Math.ceil((Date.parse(value ?? '') - now) / 1000)
    return !Number.isFinite(secs) || secs <= 0 ? fallback : secs
}
function softFailure(status, retryAfter) {
    return Object.assign(new Error('Reading catalog provider request failed'), {providerStatus: status, retryAfter})
}
async function requestJson(fetcher, clock, provider, {url, body}) {
    const headers = {Accept: provider === 'KITSU' ? 'application/vnd.api+json' : 'application/json', 'User-Agent': 'OmniList/1.0'}
    if (body) headers['Content-Type'] = 'application/json'
    const response = await fetcher(url, {method: body ? 'POST' : 'GET', headers, credentials: 'omit',
        redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
        signal: AbortSignal.timeout(6500), ...(body && {body: JSON.stringify(body)})})
    if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        const status = response.status
        throw softFailure(status, retrySeconds(response.headers.get('retry-after'), clock(), status === 429 ? 60 : 15 * 60))
    }
    const type = response.headers.get('content-type') ?? ''
    if (!/^(?:application\/(?:vnd\.api\+)?json)(?:\s*;|$)/i.test(type) || !response.body) {
        await response.body?.cancel().catch(() => {})
        throw new Error('Unexpected provider response format')
    }
    const chunks = []
    let size = 0
    const reader = response.body.getReader()
    for (;;) {
        const {done, value} = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > MAX_RESPONSE) {
            await reader.cancel().catch(() => {})
            throw new Error('Reading catalog provider response exceeded its limit')
        }
        chunks.push(Buffer.from(value))
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function createReadingProviderLookup({fetcher = fetch, clock = Date.now} = {}) {
    const cache = new Map(), pending = new Map(), activeProviders = new Set(), nextStart = new Map(), cooldown = new Map()
    const snapshot = result => structuredClone(result)
    async function run(provider, key, request, decode, missingIsEmpty = false) {
        const now = clock(), cacheKey = provider + '|' + key
        const saved = cache.get(cacheKey)
        if (saved?.until > now) return {...snapshot(saved.result), cached: true}
        if (saved) cache.delete(cacheKey)
        const active = pending.get(cacheKey)
        if (active) return snapshot(await active)
        const denied = cooldown.get(provider)
        if (denied?.until > now) return {provider, state: denied.state, retryAfter: Math.ceil((denied.until - now) / 1000)}
        const gap = nextStart.get(provider) ?? 0
        if (gap > now || activeProviders.has(provider)) return {provider, state: 'cooldown', retryAfter: Math.max(1, Math.ceil((gap - now) / 1000))}
        activeProviders.add(provider)
        nextStart.set(provider, now + providers[provider].spacing)
        const remember = result => {
            if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value)
            cache.set(cacheKey, {result, until: clock() + (result.state === 'unmatched' ? NEGATIVE_TTL : POSITIVE_TTL)})
            return result
        }
        const task = (async () => {
            try {
                const value = await requestJson(fetcher, clock, provider, request)
                return remember(decode(value, clock()))
            } catch (error) {
                if (['fixture_missing','fixture_incomplete'].includes(error?.code)) return {provider,state:error.code}
                if (error?.code === 'tape_budget_exhausted') return {provider,state:'provider-budget'}
                const status = error?.providerStatus
                if ([401, 403, 429].includes(status)) {
                    const state = status === 429 ? 'rate_limited' : status === 401 ? 'authentication_required' : 'blocked'
                    const retryAfter = error.retryAfter
                    cooldown.set(provider, {state, until: clock() + retryAfter * 1000})
                    return {provider, state, retryAfter}
                }
                if (status === 404 && missingIsEmpty) return remember({provider, state: 'unmatched'})
                return {provider, state: 'unavailable'}
            }
        })()
        pending.set(cacheKey, task)
        try {
            return snapshot(await task)
        } finally {
            pending.delete(cacheKey)
            activeProviders.delete(provider)
        }
    }
    function decodeCandidates(provider, payload, now, includeAllReturned) {
        const rows = provider === 'KITSU' ? payload?.data : payload?.results
        if (!Array.isArray(rows)) {
            throw new Error('Provider did not return a search response')
        }
        const entries = includeAllReturned ? rows : rows.slice(0, LIMIT)
        const results = provider === 'KITSU'
            ? entries.map(row => normalizeKitsu(row, payload.included, now))
            : entries.map(result => normalizeMangaUpdates(result?.record, now))
        const candidates = [...new Map(results.filter(Boolean).map(r => [r.externalId, r])).values()]
        if (results.length && !candidates.length) throw new Error('Search schema did not include valid edition records')
        const total = Number(provider === 'KITSU' ? payload.meta?.count : payload.total_hits)
        const truncated = provider === 'KITSU' && Boolean(payload.links?.next) ||
            (Number.isFinite(total) ? total > results.length : results.length >= LIMIT)
        if (truncated || results.some(item => !item)) return {provider,state:'incomplete',candidates}
        return {provider, state: candidates.length ? 'candidates' : 'unmatched', candidates}
    }
    function summarize(results) {
        const candidates = results.flatMap(result => result.candidates ?? [])
        const unavailable = results.filter(result => !['candidates', 'unmatched'].includes(result.state)).length
        return {state: unavailable === results.length ? 'unavailable' : unavailable ? 'partial' : candidates.length ? 'candidates' : 'unmatched',
            candidates, providers: results.map(({candidates: ignored, ...state}) => state)}
    }
    async function lookupReadingProviders(input, {includeAllReturned = false} = {}) {
        const [title, selected] = validateTitle(input)
        const key = (includeAllReturned ? 'batch-query|' : 'query|') + normalizedKey(title)
        return summarize(await Promise.all(selected.map(provider => run(provider, key,
            searchRequest(provider, title), (payload, now) => decodeCandidates(provider, payload, now, includeAllReturned)))))
    }
    async function lookupAuthorizedAniList(title) {
        if (process.env.OMNILIST_READING_BATCH_ANILIST_AUTHORIZED !== '1') invalid('AniList is unavailable for reading batches.')
        const [term] = validateTitle({title, providers:['ANILIST']}, provider => provider === 'ANILIST')
        return summarize([await run('ANILIST', 'query|' + normalizedKey(term), AniList.searchRequest(term), AniList.normalize)])
    }
    async function readReadingProviderRecord(input) {
        if (!isObject(input) || Object.keys(input).some(key => !['provider', 'externalId'].includes(key)) ||
            !providerKnown(input.provider) || !numericId(input.externalId)) invalid('Select one exact provider record.')
        const {provider} = input, id = numericId(input.externalId)
        return run(provider, 'record|' + id, recordRequest(provider, id), (payload, now) => {
            const candidate = provider === 'KITSU' ? normalizeKitsu(payload?.data, payload?.included, now) : normalizeMangaUpdates(payload, now)
            if (!candidate || candidate.externalId !== id) throw new Error('Unexpected provider record identity')
            candidate.pageDetail=require('../services/readingPage').recordDetail(provider,payload)
            return {provider, state: 'candidate', candidate}
        }, true)
    }
    return {lookupReadingProviders, readReadingProviderRecord, lookupAuthorizedAniList}
}

module.exports = {...createReadingProviderLookup(), createReadingProviderLookup}
