const {canonicalEntityRef} = require('./entityRef')
const itchSlug = '[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?'
const itchIdentity = new RegExp(`^(${itchSlug})/(${itchSlug})$`, 'i')
const itchReserved = new Set(['about', 'browse', 'collections', 'community', 'dashboard', 'devlog', 'docs', 'feed', 'games', 'jam', 'jams',
    'login', 'manage', 'my-games', 'posts', 'profile', 'search', 'support', 'tools', 'updates', 'uploads'])

class GameError extends Error {
    constructor(message, status = 400, code = 'invalid_input', retryAfter = null) {
        super(message)
        Object.assign(this, {status, code, retryAfter})
    }
}

function text(value, max = 200, name = 'value') {
    if (typeof value !== 'string' || value.length > max) throw new GameError(`Invalid ${name}`)
    return value.trim()
}

function discoveryText(value, label, max = 500) {
    const result = text(value, max, label)
    if (!result || /[\u0000-\u001f\u007f\\]|(?:[a-z][a-z\d.+-]*:\/|(?:file|https?|ftp):|\bwww\.)|(?:^|\s)(?:\.{1,2})?\/|(?:^|\s)~\//i.test(result)) {
        throw new GameError(`Invalid ${label}; use text without URLs or paths`)
    }
    return result
}

function privateTrackingText(value, max, name) {
    const result = text(value, max, name)
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\\]|(?:[a-z][a-z\d.+-]*:\/\/|(?:file|https?|ftp|data):|\bwww\.)|(?:^|\s)(?:[a-z]:|~|\.\.?)?\/\S|(?:^|\s)[\w.-]+\/[\w.-]+\/[\w.-]+/i.test(result)) {
        throw new GameError('Enter text without URLs or file paths for ' + name)
    }
    return result
}

function objectId(value) {
    if (!/^[a-f\d]{24}$/i.test(String(value ?? ''))) throw new GameError('Invalid game ID')
    return String(value)
}

function sourceIdentity(provider, input) {
    const source = text(provider, 20, 'source').toUpperCase()
    let id = text(input, 500, 'source ID')
    let url
    if (/^https?:\/\//i.test(id)) {
        try { url = new URL(id) } catch { throw new GameError('Invalid source URL') }
        if (url.username || url.password || url.port) throw new GameError('Invalid source URL')
        const host = url.hostname.toLowerCase().replace(/^www\.(?=f95zone\.(?:to|com|ninja)$)/, '')
        if (source === 'VNDB' && host === 'vndb.org') id = url.pathname.replace(/^\//, '').replace(/\/$/, '')
        else if (source === 'F95' && ['f95zone.to', 'f95zone.com', 'f95zone.ninja'].includes(host)) {
            // Browser and Website must agree on the final numeric suffix even
            // when the title includes a dotted version. Ignore query/fragment.
            const thread = /^\/threads\/(?:([^/]+)\.)?(\d+)(?:\/|$)/.exec(url.pathname)
            let slug
            try { slug = decodeURIComponent(thread?.[1] ?? '') } catch { throw new GameError('Invalid thread path') }
            if (!thread || /\/threads\//i.test(url.pathname.slice(1)) ||
                (thread[1] && (!slug.trim() || /^\.+$|[\/\\?#@:%\p{Cc}\p{Cf}]/u.test(slug)))) throw new GameError('Invalid thread path')
            id = thread[2].replace(/^0+/, '')
        } else if (source === 'STEAM' && host === 'store.steampowered.com') id = url.pathname.match(/^\/app\/(\d+)(?:\/|$)/)?.[1] ?? ''
        else if (source === 'ITCHIO' && /^[a-z0-9-]+\.itch\.io$/.test(host)) id = `${host.split('.')[0]}/${url.pathname.match(/^\/([a-z0-9-]+)\/?$/i)?.[1] ?? ''}`
        else throw new GameError('URL does not match the selected source')
    }
    if (source === 'VNDB' && /^v?[1-9]\d*$/i.test(id)) {
        id = `v${id.replace(/^v/i, '')}`
        return {source, externalId: id, url: `https://vndb.org/${id}`, relation: 'work'}
    }
    // The numeric ID is permanent. The human-readable slug may change on a rename.
    if (source === 'IGDB' && /^[1-9]\d{0,9}$/.test(id) && Number(id)<=4294967295) {
        return {source,externalId:id,url:'https://api.igdb.com/v4/games/'+id,relation:'work'}
    }
    if (['F95', 'STEAM'].includes(source) && /^[1-9]\d{0,14}$/.test(id)) {
        return {source, externalId: id, url: source === 'F95' ? `https://f95zone.to/threads/${id}/` : `https://store.steampowered.com/app/${id}/`, relation: source === 'F95' ? 'release' : 'storefront'}
    }
    if (source === 'ITCHIO' && itchIdentity.test(id)) {
        id = id.toLowerCase()
        const [developer, slug] = id.split('/')
        if (itchReserved.has(slug)) throw new GameError('Use an itch.io project ID')
        return {source, externalId: id, url: `https://${developer}.itch.io/${slug}`, relation: 'storefront'}
    }
    throw new GameError('Invalid or unsupported source ID')
}

function sourceIdOnly(provider, input) {
    const id = text(input, 180, 'provider ID')
    if (/[\\:?#]/.test(id)) throw new GameError('Use a canonical provider ID')
    return sourceIdentity(provider, id)
}

function gameRef(id) { return canonicalEntityRef({provider: 'OMNILIST', domain: 'GAME', externalId: objectId(id)}) }
function safeImage(value) {
    try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password ? url.href : '' } catch { return '' }
}
function numberOrNull(value, min = 0, max = Infinity) {
    if (value === null || value === undefined || value === '') return null
    const number = Number(value)
    return Number.isFinite(number) && number >= min && number <= max ? number : null
}
function versionComparison(installed, latest, sourceId) {
    if (!installed?.value || !latest || String(installed.sourceRecordId ?? '') !== String(sourceId) || installed.channel || installed.platform) return 'unknown'
    return installed.value.trim() === latest.trim() ? 'same' : 'different'
}
const gameStatuses = ['planning', 'playing', 'caught-up', 'completed', 'on-hold', 'dropped']

function libraryPatch(body, sourceIds = []) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new GameError('Invalid library state')
    const patch = {}
    if (body.status !== undefined) {
        if (!gameStatuses.includes(body.status)) throw new GameError('Invalid play status')
        patch.status = body.status
    }
    for (const [key, max] of [['rating', 10], ['progress', 100]]) {
        if (key === 'rating' && body.rating === null) {
            patch.rating = -1
        } else if (body[key] !== undefined) {
            if (typeof body[key] !== 'number' || numberOrNull(body[key], 0, max) === null) throw new GameError(`Invalid ${key}`)
            patch[key] = body[key]
        }
    }
    if (body.notes !== undefined) patch.notes = privateTrackingText(body.notes, 10000, 'notes')
    if (body.personalTags !== undefined) {
        if (!Array.isArray(body.personalTags) || body.personalTags.length > 30) throw new GameError('Maximum 30 personal tags')
        patch.personalTags = [...new Set(body.personalTags.map(tag => text(tag, 60, 'tag')).filter(Boolean))]
    }
    for (const key of ['installedVersion', 'playedVersion', 'savedVersion']) {
        if (body[key] === undefined) continue
        const version = body[key]
        if (key === 'installedVersion' && version === null) { patch[key] = null; continue }
        if (!version || typeof version !== 'object' || Array.isArray(version)) throw new GameError(`Invalid ${key}`)
        const sourceRecordId = version.sourceRecordId ? objectId(version.sourceRecordId) : null
        if (sourceRecordId && !sourceIds.map(String).includes(sourceRecordId)) throw new GameError('Version source is not attached to this game')
        patch[key] = {value: privateTrackingText(version.value ?? '', 120, key), sourceRecordId, channel: privateTrackingText(version.channel ?? '', 80, key), platform: privateTrackingText(version.platform ?? '', 80, key)}
        if (key === 'savedVersion') {
            for (const field of ['value', 'channel', 'platform']) {
                if (/[\\/]|\b(?:https?|file|ftp):/i.test(patch[key][field])) throw new GameError('Enter a saved game version without URLs or paths')
            }
        }
    }
    return patch
}
module.exports = {GameError, text, privateTrackingText, discoveryText, objectId, sourceIdentity, sourceIdOnly, gameRef, safeImage, numberOrNull, versionComparison, gameStatuses, libraryPatch}
