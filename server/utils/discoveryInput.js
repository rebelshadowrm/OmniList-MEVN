const {createHash} = require('node:crypto')
const {GameError, sourceIdentity, sourceIdOnly, text, discoveryText} = require('./gameInput')
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const BROWSER_FORMAT = 'omnilist.game-discovery'
const MAX_ROWS = 5000
const tierScores = new Map([['_S', 95], ['S', 95], ['A', 85], ['B', 75], ['C', 65], ['D', 50]])
const proposedTierScore = tier => tierScores.get(tier) ?? null
const titleKey = value => String(value ?? '').normalize('NFKC').toLowerCase()
    .replace(/\[[^\]]*\]/g, ' ').replace(/\b(?:v(?:ersion)?\s*)?\d+(?:\.\d+)+(?:[a-z]\b)?/g, ' ')
    .replace(/\b(?:pc|windows|linux|mac|compressed|renpy)\b/g, ' ').replace(/[^\p{L}\p{N}]+/gu, '')

function objectFields(value, allowed, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).some(key => !allowed.includes(key))) throw new GameError(`Invalid Browser ${label} fields`)
}

function browserDate(value, label) {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) throw new GameError(`Invalid Browser ${label}`)
    const date = new Date(value)
    if (!Number.isFinite(+date) || date.toISOString() !== value) throw new GameError(`Invalid Browser ${label}`)
    return value
}

function parseBrowser(data) {
    objectFields(data, ['format', 'version', 'exportedAt', 'records'], 'export')
    if (data.version !== 1) throw new GameError('Unsupported Browser game discovery version')
    browserDate(data.exportedAt, 'export date')
    if (!Array.isArray(data.records) || !data.records.length || data.records.length > MAX_ROWS) {
        throw new GameError('Supply 1–5000 Browser discovery records')
    }
    const ids = new Set(), seen = new Set(), rows = []
    for (const [index, raw] of data.records.entries()) {
        try {
            objectFields(raw, ['id', 'title', 'aliases', 'sources', 'discoveredAt'], 'record')
            if (typeof raw.id !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(raw.id)) throw new GameError('Invalid Browser record ID')
            const id = raw.id.toLowerCase()
            if (ids.has(id)) throw new GameError('Repeated Browser record ID')
            if (!Array.isArray(raw.aliases) || raw.aliases.length > 30) throw new GameError('Invalid Browser aliases')
            if (!Array.isArray(raw.sources) || !raw.sources.length || raw.sources.length > 20) throw new GameError('Supply 1–20 Browser source IDs')
            const title = discoveryText(raw.title, 'Browser title')
            const aliases = [...new Set(raw.aliases.map(alias => discoveryText(alias, 'Browser alias')))]
            const discoveredAt = browserDate(raw.discoveredAt, 'discovery date')
            const references = new Map(raw.sources.map(ref => {
                objectFields(ref, ['provider', 'externalId'], 'source')
                if (!['F95', 'ITCHIO'].includes(ref.provider)) throw new GameError('Unsupported Browser source provider')
                const {source, externalId} = sourceIdOnly(ref.provider, ref.externalId)
                return [`${source}:${externalId}`, {provider: source, externalId}]
            }))
            ids.add(id)
            for (const [key, source] of references) {
                const duplicate = seen.has(key)
                seen.add(key)
                const record = {id, title, aliases, sources: [source], discoveredAt}
                // A new export timestamp alone must not change the evidence or the draft.
                rows.push({index: rows.length, recordIndex: index, key, title, identity: {source: source.provider, externalId: source.externalId},
                    origin: 'browser', kind: 'discovered', duplicate,
                    evidence: {digest: hash(record), importedFrom: BROWSER_FORMAT, generatedAt: discoveredAt, record}})
            }
        } catch (error) {
            rows.push({index: rows.length, recordIndex: index, error: error.message})
        }
        if (rows.length > MAX_ROWS) throw new GameError('Browser export exceeds 5000 source rows')
    }
    return rows
}

function parseDiscovery(input) {
    let data
    try { data = typeof input === 'string' ? JSON.parse(input) : input } catch { throw new GameError('Invalid discovery JSON') }
    if (data?.format === BROWSER_FORMAT || Object.hasOwn(data ?? {}, 'records')) {
        if (data.format !== BROWSER_FORMAT) throw new GameError('Unknown Browser discovery format')
        return parseBrowser(data)
    }
    const items = Array.isArray(data) ? data : data?.items
    if (!Array.isArray(items) || !items.length || items.length > 5000) throw new GameError('Supply 1–5000 records in a JSON array or items array')
    const seen = new Set()
    return items.map((raw, index) => {
        try {
            if (typeof raw === 'string') raw = {url: raw}
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new GameError('Expected a record')
            if (JSON.stringify(raw).length > 30000) throw new GameError('Record exceeds 30 KB')
            const path = raw.path ? text(raw.path, 2000, 'installation path') : null
            // Only an explicit source URL/ID is authoritative. Lookup candidates remain hints.
            const url = raw.url ?? raw.sourceUrl ?? raw.threadUrl
            const identity = url ? sourceIdentity('F95', text(url, 500, 'thread URL')) : raw.threadId ? sourceIdentity('F95', String(raw.threadId)) : null
            if (!path && !identity) throw new GameError('A local path or explicit F95 thread URL/ID is required')
            const title = text(raw.title ?? raw.parsedTitle ?? (identity ? `F95 ${identity.externalId}` : raw.originalFolderName ?? ''), 500, 'title')
            if (!title) throw new GameError('Title is required')
            const key = path ? `local:${hash(path.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase())}` : `F95:${identity.externalId}`
            const duplicate = seen.has(key); seen.add(key)
            return {index, key, title, path, identity, kind: path ? 'installed' : 'discovered', duplicate,
                evidence: {digest: hash(raw), importedFrom: text(data?.format ?? 'discovery-json', 100), generatedAt: data?.generatedAt ?? null, record: raw}}
        } catch (error) { return {index, error: error.message} }
    })
}
module.exports = {hash, titleKey, parseDiscovery, proposedTierScore}
