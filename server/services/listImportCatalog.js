const {open} = require('node:fs/promises')
const {join} = require('node:path')
const {canonicalEntityRef} = require('../utils/entityRef')

const maxBytes = 16 * 1024 * 1024
const kinds = new Set(['ANIME', 'MANGA'])
const validId = value => Number.isInteger(value) && value > 0 && value <= 2_147_483_647
const unavailable = {kinds: new Set(), byRef: new Map()}
const bundled = new Map()
let cachedPath, cachedFile

async function load(path) {
    const file = await open(path, 'r')
    try {
        const info = await file.stat()
        if (!info.isFile() || info.size > maxBytes) throw new Error('Invalid import catalog file size')
        const buffer = Buffer.alloc(info.size + 1)
        const {bytesRead} = await file.read(buffer, 0, buffer.length, 0)
        if (bytesRead !== info.size) throw new Error('Import catalog file changed during read')
        return index(JSON.parse(buffer.toString('utf8', 0, bytesRead)))
    } finally { await file.close() }
}

function index(data) {
    if (data?.format !== 'omnilist.import-catalog.v1' || typeof data.source !== 'string' || !data.source.trim()
        || data.source.length > 300 || /[\u0000-\u001f\u007f]|[a-z]:\\/i.test(data.source)
        || (data.revision !== undefined && (typeof data.revision !== 'string' || !/^[a-z0-9_.:-]{1,80}$/i.test(data.revision)))
        || !Array.isArray(data.kinds) || !data.kinds.length || !data.kinds.every(kind => kinds.has(kind))
        || !Array.isArray(data.works) || data.works.length > 100_000) throw new Error('Invalid import catalog format')
    const byRef = new Map(), ambiguous = new Set(), covered = new Set(data.kinds)
    const metadataSnapshot = {attribution: data.source.trim(), ...(data.revision && {revision: data.revision})}
    for (const entry of data.works) {
        const {title, mediaType, mal, anilist} = entry ?? {}
        if (!covered.has(mediaType) || typeof title !== 'string' || !title.trim() || title.length > 500 ||
            /[\u0000-\u001f\u007f]|https?:\/\/|[a-z]:\\/i.test(title) ||
            (mal !== undefined && !validId(mal)) || (anilist !== undefined && !validId(anilist)) || (!mal && !anilist)) {
            throw new Error('Invalid import catalog record')
        }
        const refs = [['MAL', mal], ['ANILIST', anilist]].filter(([, id]) => id)
            .map(([provider, externalId]) => canonicalEntityRef({provider, domain: mediaType, externalId}))
        const work = {title: title.trim(), refs, key: refs.map(ref => ref.key).join('|'), metadataSnapshot}
        for (const ref of refs) {
            const prior = byRef.get(ref.key)
            if (prior && (prior.key !== work.key || prior.title !== work.title)) ambiguous.add(ref.key)
            byRef.set(ref.key, work)
        }
    }
    return {kinds: covered, byRef, ambiguous}
}

function loadOrUnavailable(path) {
    return load(path).catch(() => {
        console.warn('List import catalog is unavailable: check the snapshot.')
        return unavailable
    })
}

function catalog(domain) {
    const path = process.env.OMNILIST_IMPORT_CATALOG_FILE
    if (!path) {
        if (!bundled.has(domain)) {
            bundled.set(domain, loadOrUnavailable(join(__dirname, '../catalog-data', `${domain.toLowerCase()}.json`)))
        }
        return bundled.get(domain)
    }
    if (cachedPath !== path) {
        cachedPath = path
        cachedFile = loadOrUnavailable(path)
    }
    return cachedFile
}

async function lookup(refs) {
    const requested = refs.filter(ref => kinds.has(ref.domain))
    const domains = new Set(requested.map(ref => ref.domain))
    const snapshots = new Map(await Promise.all([...domains].map(async domain => [domain, await catalog(domain)])))
    return new Map(requested.map(ref => {
        const snapshot = snapshots.get(ref.domain)
        const work = snapshot.byRef.get(ref.key)
        const state = work ? work.refs.some(alias => snapshot.ambiguous.has(alias.key)) ? 'ambiguous' : 'matched'
            : snapshot.kinds.has(ref.domain) ? 'no_match' : 'catalog_unavailable'
        return [ref.key, state === 'matched' ? {state, work} : {state}]
    }))
}

module.exports = {lookup}
