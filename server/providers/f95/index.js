const tagNames = require('./tags')
const {requestJson} = require('../http')
const {GameError, sourceIdentity, numberOrNull, safeImage} = require('../../utils/gameInput')
const {publicText} = require('../../utils/readingTitle')

function tagArray(value) {
    if (Array.isArray(value)) return value
    if (typeof value !== 'string') return []
    try {
        const parsed = JSON.parse(value)
        return Array.isArray(parsed) ? parsed : []
    } catch { return [] }
}

// F95 listings sometimes publish the former title as a standalone field
// in the overview. Ignore narrative mentions, release notes and filenames.
function formerTitles(description) {
    const titles = []
    for (const line of description.split(/[\r\n]+/)) {
        const match = /^(?:(?:formerly|previously) known as(?:\s*:)?|(?:former|previous|original) title\s*:)\s+(.{1,200})$/iu.exec(line.trim())
        if (!match) continue
        const title = match[1].trim().replace(/^"(.+)"$|^“(.+)”$/u,'$1$2')
        if (!/[.;]\s|[.;]$|\||\.(?:exe|zip|rar)$/iu.test(title)) titles.push(title)
        if (titles.length === 8) break
    }
    return titles
}

function normalizeThread(raw, threadId, fetchedVia) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.INDEX_ERROR || typeof raw.name !== 'string' || !raw.name.trim() || typeof raw.version !== 'string') throw new GameError('F95 metadata unavailable or incompatible', 502, raw?.INDEX_ERROR ? 'unavailable' : 'schema_mismatch')
    const date = value => {
        const seconds = numberOrNull(value)
        return seconds && seconds < 100_000_000_000 ? new Date(seconds * 1000).toISOString() : null
    }
    // Preserve unknown numeric enums instead of guessing their meaning.
    const statusRaw = String(raw.status ?? '')
    const statuses = {1: 'ongoing', 2: 'completed', 3: 'on-hold', 4: 'abandoned'}
    const indexed = tagArray(raw.tags)
    const description = typeof raw.description === 'string' ? raw.description.slice(0, 30000) : ''
    // Some indexers serialize title lists as JSON.
    const titleKey = name => name.normalize('NFKC').toLowerCase().trim().replace(/\s+/g,' ')
    const seen = new Set([titleKey(raw.name)])
    const aliases = []
    for (const value of [...tagArray(raw.aliases).slice(0,64), ...formerTitles(description)]) {
        let alias
        try { alias = publicText(value?.title ?? value,500) } catch { continue }
        const key = titleKey(alias)
        if (seen.has(key)) continue
        seen.add(key)
        aliases.push(alias)
        if (aliases.length === 64) break
    }
    const tagIds = [...new Set(indexed.filter(value => Number.isSafeInteger(value) && value > 0))]
    const tags = [...new Set([...indexed,...tagArray(raw.unknown_tags)].flatMap(value => {
        if (Number.isSafeInteger(value)) return tagNames[value] && tagNames[value]!=='unknown' ? [tagNames[value]] : []
        try { return [publicText(value,80)] } catch { return [] }
    }))]
    return {
        metadata: {
            title: raw.name.slice(0, 500), description,
            tags, tagIds,
            ...(aliases.length && {aliases}),
            threadId, threadUrl: sourceIdentity('F95', threadId).url,
            currentVersion: typeof raw.version === 'string' ? raw.version.slice(0, 120) : null,
            developer: typeof raw.developer === 'string' ? raw.developer.slice(0, 500) : null,
            statusRaw, status: statuses[statusRaw] ?? 'unknown', sourceType: String(raw.type ?? ''),
            rating: {average: numberOrNull(raw.score, 0, 5), count: numberOrNull(raw.votes) ?? 0, scale: 5, source: 'F95'},
            sourceUpdatedAt: date(raw.last_updated), dateOrigin: 'indexer-observed',
            image: safeImage(raw.image_url),
        },
        fetchedVia, schemaVersion: 1, upstreamCachedAt: date(raw.LAST_CACHED),
    }
}

class F95Provider {
    constructor() { this.capabilities = {lookup: true, changeCheck: true, search: false} }
    async getThread() { throw new Error('getThread must be implemented') }
    async checkChanges() { throw new Error('checkChanges must be implemented') }
}
class F95CheckerCacheProvider extends F95Provider {
    constructor({baseUrl = 'https://api.f95checker.dev', request = requestJson, fetchedVia = 'checker-cache'} = {}) {
        super()
        const url = new URL(baseUrl)
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Invalid F95 base URL configuration')
        this.baseUrl = url.href.replace(/\/$/, '')
        this.request = request
        this.fetchedVia = fetchedVia
    }
    async checkChanges(ids) {
        const valid = [...new Set(ids.map(id => sourceIdentity('F95', id).externalId))]
        const changes = []
        for (let index = 0; index < valid.length; index += 10) {
            const chunk = valid.slice(index, index + 10)
            const data = await this.request(`${this.baseUrl}/fast?ids=${chunk.join(',')}`)
            for (const id of chunk) {
                const token = numberOrNull(data?.[id])
                if (token === null || !Number.isInteger(token) || token > Date.now() / 1000) throw new GameError('Invalid F95 change response', 502, 'schema_mismatch')
                changes.push({threadId: id, changeToken: String(token)})
            }
        }
        return changes
    }
    async getThread(id, {changeToken} = {}) {
        const threadId = sourceIdentity('F95', id).externalId
        const token = changeToken ?? (await this.checkChanges([threadId]))[0].changeToken
        if (!/^\d+$/.test(token)) throw new GameError('Invalid change token')
        const raw = await this.request(`${this.baseUrl}/full/${threadId}?ts=${token}`)
        return {...normalizeThread(raw, threadId, this.fetchedVia), changeToken: token}
    }
}
class SelfHostedF95IndexerProvider extends F95CheckerCacheProvider {
    constructor(options = {}) {
        if (!options.baseUrl) throw new Error('F95_INDEXER_URL is required for self-hosted mode')
        super({...options, fetchedVia: 'self-hosted'})
    }
}
function createF95Provider(env = process.env, options = {}) {
    switch (env.F95_PROVIDER ?? 'disabled') {
        case 'checker-cache': return new F95CheckerCacheProvider(options)
        case 'self-hosted': return new SelfHostedF95IndexerProvider({...options, baseUrl: env.F95_INDEXER_URL})
        case 'disabled': throw new GameError('F95 metadata refresh is not configured', 503, 'disabled')
        default: throw new GameError('Invalid F95 provider configuration', 503, 'disabled')
    }
}
module.exports = {F95Provider, F95CheckerCacheProvider, SelfHostedF95IndexerProvider, createF95Provider, normalizeThread}
