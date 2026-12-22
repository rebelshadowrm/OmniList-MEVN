const {parseStringPromise} = require('xml2js')
const {GameError, text, numberOrNull} = require('./gameInput')

const MAX_BYTES = 5_000_000
const MAX_ROWS = 1000
const CSV_COLUMNS = ['mediaType', 'source', 'externalId', 'title', 'status', 'progress', 'progressTotal', 'progressUnit', 'rating', 'notes', 'personalTags', 'installedVersion', 'playedVersion', 'sources', 'visibility']
const states = ['planning', 'watching', 'reading', 'playing', 'completed', 'on-hold', 'dropped', 'repeating']
const defaults = {ANIME: ['ANILIST', 'episodes'], MANGA: ['ANILIST', 'chapters'], BOOK: ['OPENLIBRARY', 'books'], MOVIE: ['TMDB', 'movie'], TV: ['TMDB', 'episodes'], GAME: ['OMNILIST', 'percent']}
const fail = message => { throw new GameError(message) }

// RFC 4180 fields, including multiline quoted values. Reject ambiguous input.
function parseCsv(content) {
    const records = [], record = []
    let field = '', quoted = false, closed = false
    const pushField = () => { record.push(field); field = ''; closed = false }
    const pushRecord = () => { pushField(); if (record.some(v => v !== '')) records.push(record.splice(0)); else record.length = 0 }
    for (let i = 0; i < content.length; i++) {
        const c = content[i]
        if (quoted) {
            if (c === '"' && content[i + 1] === '"') { field += '"'; i++ }
            else if (c === '"') { quoted = false; closed = true }
            else field += c
        } else if (c === '"') {
            if (field || closed) fail('Unexpected quote in CSV')
            quoted = true
        } else if (c === ',') pushField()
        else if (c === '\n' || c === '\r') { if (c === '\r' && content[i + 1] === '\n') i++; pushRecord() }
        else { if (closed) fail('Unexpected text after a quoted CSV field'); field += c }
        if (records.length > MAX_ROWS + 1) fail(`Maximum ${MAX_ROWS} entries per file`)
    }
    if (quoted) fail('Unclosed CSV field')
    if (field || record.length || closed) pushRecord()
    const headers = records.shift() ?? []
    if (!headers.includes('mediaType') || !headers.includes('externalId') || new Set(headers).size !== headers.length) fail('Use the OmniList CSV template with mediaType and externalId columns')
    if (headers.some(h => !CSV_COLUMNS.includes(h))) fail('Unrecognized CSV column; use the OmniList template')
    return records.map(values => {
        if (values.length !== headers.length) fail('CSV row does not match its header')
        return Object.fromEntries(headers.map((key, i) => [key, values[i]]))
    })
}

function writeCsv(entries) {
    const cell = value => {
        let result = value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value)
        // Encode spreadsheet formula prefixes reversibly; JSON exports keep literal text.
        if (/^[=+\-@\t\r\n]/.test(result) || /^\s+[=+\-@]/.test(result) || result.startsWith("'")) result = "'" + result
        return '"' + result.replace(/"/g, '""') + '"'
    }
    return [CSV_COLUMNS.join(','), ...entries.map(e => CSV_COLUMNS.map(key => cell(e[key])).join(','))].join('\r\n') + '\r\n'
}

function structured(value, fallback) {
    if (value === '' || value == null) return fallback
    if (typeof value !== 'string') return value
    try { return JSON.parse(value) } catch { fail('Invalid JSON in a structured CSV cell') }
}

function normalizeEntry(raw, csv = false) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('Invalid list entry')
    if (csv) raw = Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, value.startsWith("'") ? value.slice(1) : value]))
    const classification = String(raw.mediaType ?? '').toUpperCase()
    const mediaType = ['VN', 'AVN'].includes(classification) ? 'GAME' : classification
    if (!defaults[mediaType]) fail('Unsupported mediaType')
    const entry = {mediaType, source: String(raw.source || defaults[mediaType][0]).toUpperCase(), externalId: text(String(raw.externalId ?? ''), 500, 'externalId'), title: text(raw.title ?? '', 500, 'title')}
    if (!entry.externalId) fail('An externalId or source URL is required')
    if (!entry.title) fail('A title is required')
    if (raw.visibility && !['public','private'].includes(raw.visibility)) fail('Invalid list visibility')
    if (raw._private || raw.visibility === 'private') entry.visibility = 'private'
    if (raw.malId && ['ANIME','MANGA'].includes(mediaType) && /^[1-9][0-9]{0,8}$/.test(String(raw.malId))) {
        entry.malId = String(raw.malId)
    }
    if (raw.catalogEvidence && typeof raw.catalogEvidence === 'object' && !Array.isArray(raw.catalogEvidence)) {
        entry.catalogEvidence = raw.catalogEvidence
    }
    if (typeof raw.image === 'string') entry.image = raw.image
    if (typeof raw.format === 'string') entry.format = raw.format
    if (Array.isArray(raw.genres)) entry.genres = raw.genres.filter(value => typeof value === 'string')
    for (const [key, max] of [['rating', 10], ['progress', mediaType === 'GAME' ? 100 : 1_000_000], ['progressTotal', 1_000_000]]) {
        if (raw[key] === '' || raw[key] == null) continue
        const number = numberOrNull(raw[key], 0, max)
        if (number === null || (key !== 'rating' && !Number.isInteger(number))) fail(`Invalid ${key}`)
        entry[key] = number
    }
    if (raw.status) {
        const active = mediaType === 'GAME' ? 'playing' : ['BOOK', 'MANGA'].includes(mediaType) ? 'reading' : 'watching'
        if (raw.status === 'caught-up' ? mediaType !== 'GAME' :
            !states.includes(raw.status) || (['watching', 'reading', 'playing'].includes(raw.status) && raw.status !== active)) {
            fail('Invalid status for this media type')
        }
        entry.status = raw.status
    }
    entry.progressUnit = raw.progressUnit || defaults[mediaType][1]
    if (entry.progressUnit !== defaults[mediaType][1]) fail(`Expected progressUnit ${defaults[mediaType][1]}`)
    if (raw.notes !== undefined && raw.notes !== null) entry.notes = text(raw.notes, 10000, 'notes')
    if (raw.personalTags !== undefined) {
        const tags = structured(raw.personalTags, [])
        if (!Array.isArray(tags) || tags.length > 30) fail('Maximum 30 personal tags')
        entry.personalTags = [...new Set(tags.map(tag => text(tag, 60, 'tag')).filter(Boolean))]
    }
    for (const key of ['installedVersion', 'playedVersion']) if (raw[key] !== undefined && raw[key] !== '') {
        if (mediaType !== 'GAME') fail('Version tracking is only supported for games')
        const version = structured(raw[key], null)
        if (!version || typeof version !== 'object' || Array.isArray(version)) fail(`Invalid ${key}`)
        entry[key] = {value: text(version.value ?? '', 120), channel: text(version.channel ?? '', 80), platform: text(version.platform ?? '', 80)}
        if (version.source || version.externalId) {
            const ref = typeof version.source === 'object' ? version.source : version
            entry[key].source = {source: text(ref.source, 30), externalId: text(String(ref.externalId ?? ''), 500)}
        }
    }
    if (raw.sources !== undefined) {
        const sources = structured(raw.sources, [])
        if (!Array.isArray(sources) || sources.length > 30) fail('Invalid source references')
        entry.sources = sources.map(s => ({source: text(s.source, 30), externalId: text(String(s.externalId ?? ''), 500)}))
    }
    return entry
}

const statusMap = {Watching: 'watching', Reading: 'reading', Completed: 'completed', 'On-Hold': 'on-hold', Dropped: 'dropped', 'Plan to Watch': 'planning', 'Plan to Read': 'planning', CURRENT: 'active', REPEATING: 'active', COMPLETED: 'completed', PAUSED: 'on-hold', DROPPED: 'dropped', PLANNING: 'planning'}
const scoreMax = {POINT_100: 100, POINT_10_DECIMAL: 10, POINT_10: 10, POINT_5: 5, POINT_3: 3}

async function parseTransfer(content, format, options = {}) {
    if (typeof content !== 'string' || Buffer.byteLength(content) > MAX_BYTES) fail('Maximum file size is 5 MB')
    content = content.replace(/^\uFEFF/, '')
    let raw, warning = null
    if (format === 'omnilist-csv') raw = parseCsv(content)
    else if (format === 'omnilist-json') {
        let file
        try { file = JSON.parse(content) } catch { fail('Invalid JSON file') }
        if (file.format !== 'omnilist-list' || file.version !== 1 || !Array.isArray(file.entries)) fail('Expected OmniList list JSON version 1')
        raw = file.entries
    } else if (format === 'mal-xml') {
        if (/<!DOCTYPE|<!ENTITY/i.test(content)) fail('XML document types and entities are not supported')
        let file
        try { file = await parseStringPromise(content, {explicitArray: false, trim: false}) } catch { fail('Invalid XML file') }
        if (!file.myanimelist) fail('Expected a MyAnimeList XML export')
        raw = []
        for (const [node, mediaType] of [['anime', 'ANIME'], ['manga', 'MANGA']]) {
            const values = file.myanimelist[node] ?? []
            for (const e of Array.isArray(values) ? values : [values]) raw.push({
                mediaType, source: e.series_anilist_id ? 'ANILIST' : 'MAL', externalId: String(e.series_anilist_id || e[mediaType === 'ANIME' ? 'series_animedb_id' : 'series_mangadb_id'] || ''),
                title: e.series_title, status: statusMap[e.my_status] ?? 'invalid', rating: e.my_score || 0,
                ...(e.series_anilist_id && {malId:e[mediaType === 'ANIME' ? 'series_animedb_id' : 'series_mangadb_id']}),
                progress: e[mediaType === 'ANIME' ? 'my_watched_episodes' : 'my_read_chapters'] || 0,
                progressTotal: e[mediaType === 'ANIME' ? 'series_episodes' : 'series_chapters'] || 0,
                ...(typeof e.my_comments === 'string' ? {notes: e.my_comments} : {}),
            })
        }
        warning = 'Dates, repeat counts, manga volumes and custom shelves are not imported. A MAL work without a confirmed mapping can be added under review.'
    } else if (format === 'anilist-json') {
        let file
        try { file = JSON.parse(content) } catch { fail('Invalid JSON file') }
        const data = file.data ?? file.raw ?? file
        const collections = ['MediaListCollection', 'anime', 'manga'].map(key => data[key]).filter(Boolean)
        if (!collections.length) fail('Expected AniList MediaListCollection JSON')
        const scoreFormat = options.scoreFormat || file.scoreFormat
        if (!scoreMax[scoreFormat]) fail('Select the score format used by this AniList export')
        raw = []
        for (const collection of collections) {
            if (!Array.isArray(collection.lists)) fail('Expected AniList collection lists')
            for (const list of collection.lists) {
                if (!Array.isArray(list.entries)) fail('Expected AniList list entries')
                for (const e of list.entries) {
                    const mediaType = e.media?.type || (collection === data.anime ? 'ANIME' : collection === data.manga ? 'MANGA' : options.mediaType)
                    const score = e.score == null ? 0 : Number(e.score)
                    const status = e.status === 'REPEATING' && mediaType === 'MANGA' ? 'repeating' :
                        statusMap[e.status] === 'active' ? mediaType === 'MANGA' ? 'reading' : 'watching' : statusMap[e.status] ?? 'invalid'
                    raw.push({mediaType, source: 'ANILIST', externalId: String(e.media?.id ?? e.mediaId ?? ''),
                        title: e.media?.title?.userPreferred || e.media?.title?.english || e.media?.title?.romaji || e.media?.title?.native,
                        status,
                        ...(score !== 0 && {rating:scoreMax[scoreFormat] === 10 ? score : score / scoreMax[scoreFormat] * 10}),
                        progress: e.progress ?? 0, progressTotal: mediaType === 'MANGA' ? e.media?.chapters ?? 0 : e.media?.episodes ?? 0,
                        ...(typeof e.notes === 'string' ? {notes: e.notes} : {}),
                        malId:e.media?.idMal, image:e.media?.coverImage?.large, format:e.media?.format, genres:e.media?.genres,
                        catalogEvidence:{
                            aliases:[...Object.values(e.media?.title ?? {}), ...(Array.isArray(e.media?.synonyms) ? e.media.synonyms : [])]
                                .filter(value => typeof value === 'string'),
                            synopsis:e.media?.description,
                            tags:Array.isArray(e.media?.tags) ? e.media.tags.map(tag => tag?.name) : [],
                            creators:Array.isArray(e.media?.staff?.edges) ?
                                e.media.staff.edges.map(edge => ({name:edge?.node?.name?.full, role:edge?.role})) : [],
                        },
                        _private: e.private === true,
                    })
                }
            }
        }
        warning = 'Scores are converted to /10. Dates, repeat counts, volume progress, custom lists, and advanced scores are not imported. Private entries stay private.'
    } else fail('Unsupported import format')
    if (!raw.length) fail('No list entries found')
    if (raw.length > MAX_ROWS) fail(`Maximum ${MAX_ROWS} entries per file; split larger exports`)
    return {warning, rows: raw.map((entry, i) => {
        try {
            return {row: i + 1, entry: normalizeEntry(entry, format === 'omnilist-csv')}
        } catch (error) { return {row: i + 1, title: typeof entry?.title === 'string' ? entry.title.slice(0, 500) : '', error: error.message} }
    })}
}

module.exports = {MAX_BYTES, MAX_ROWS, CSV_COLUMNS, defaults, parseCsv, writeCsv, normalizeEntry, parseTransfer}
