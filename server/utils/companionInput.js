const {canonicalEntityRef,catalogRef} = require('./entityRef')
const {catalogUrl} = require('./readerLocation')
const {GameError, privateTrackingText, sourceIdentity} = require('./gameInput')

const kinds = ['GAME', 'VN', 'AVN', 'ANIME', 'MANGA', 'MANHWA', 'MANHUA', 'WEBCOMIC', 'MOVIE', 'TV', 'BOOK']
const gameKinds = ['GAME', 'VN', 'AVN']
const readingKinds = ['MANGA', 'MANHWA', 'MANHUA', 'WEBCOMIC', 'BOOK']

class ApiError extends Error {
    constructor(status, code, message, details) {
        super(message)
        Object.assign(this, {status, code, details})
    }
}

function invalid(field) {
    throw new ApiError(400, 'invalid_request', `Invalid ${field}`)
}

function shape(value, allowed, field) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).some(key => !allowed.includes(key))) invalid(field)
    return value
}

function string(value, max, field) {
    if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) invalid(field)
    return value.trim()
}

function id(value, field = 'id') {
    if (typeof value !== 'string' || !/^[a-f\d]{24}$/i.test(value)) invalid(field)
    return value.toLowerCase()
}

function key(value) {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value)) invalid('key')
    return value
}

function choice(value, values, field) {
    if (!values.includes(value)) invalid(field)
    return value
}

function number(value, max, field) {
    if (!Number.isFinite(value) || value < 0 || value > max) invalid(field)
    return value
}

function revision(value) {
    if (!Number.isSafeInteger(value) || value < 0) invalid('baseRevision')
    return value
}

function bool(value, field) {
    if (typeof value !== 'boolean') invalid(field)
    return value
}

function array(value, max, parse, field) {
    if (!Array.isArray(value) || value.length > max) invalid(field)
    return value.map(parse)
}

function optional(value, parse) {
    return value === null ? null : parse(value)
}

function fields(value, parsers, field) {
    return Object.fromEntries(Object.entries(shape(value, Object.keys(parsers), field))
        .map(([name, entry]) => [name, parsers[name](entry)]))
}

function url(value) {
    const normalized = string(value, 2048, 'url')
    let parsed
    try { parsed = new URL(normalized) } catch { invalid('url') }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) invalid('url')
    return normalized
}

function date(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value)) invalid('date')
    const timestamp = new Date(value)
    if (Number.isNaN(+timestamp) || timestamp.toISOString().slice(0, 10) !== value) invalid('date')
    return value
}

function externalRef(value) {
    shape(value, ['provider', 'domain', 'externalId'], 'external reference')
    const provider = string(value.provider, 32, 'provider').toUpperCase()
    if (provider === 'OMNILIST' || !/^[A-Z][A-Z0-9_-]*$/.test(provider)) invalid('provider')
    const domain = choice(value.domain, kinds, 'domain')
    const externalId = string(value.externalId, 180, 'externalId')
    if (gameKinds.includes(domain) && ['VNDB', 'F95', 'STEAM', 'IGDB', 'ITCHIO'].includes(provider)) {
        try {
            return canonicalEntityRef({provider, domain: 'GAME', externalId: sourceIdentity(provider, externalId).externalId})
        } catch { invalid('game externalId') }
    }
    return catalogRef({provider, domain, externalId})
}

const title = value => string(value, 500, 'title')
const refs = value => array(value, 20, externalRef, 'externalRefs')
const alias = value => {
    shape(value, ['title', 'language'], 'alias')
    const language = string(value.language, 35, 'language')
    try { return {title: title(value.title), language: Intl.getCanonicalLocales(language)[0]} } catch { invalid('alias') }
}
const link = value => {
    shape(value, ['label', 'url'], 'source link')
    return {label: string(value.label, 160, 'label'), url: url(value.url)}
}
const chapter = value => string(value, 100, 'chapter')
const period = value => {
    shape(value, ['startDate', 'endDate', 'afterChapter'], 'release break')
    const startDate = date(value.startDate)
    const endDate = value.endDate == null ? null : date(value.endDate)
    if (endDate && endDate < startDate) invalid('endDate')
    return {startDate, endDate, afterChapter: value.afterChapter == null ? null : chapter(value.afterChapter)}
}
const publication = value => fields(value, {
    status: v => choice(v, ['unknown', 'announced', 'releasing', 'season_break', 'hiatus', 'completed', 'cancelled'], 'release status'),
    seasonBreaks: v => array(v, 30, period, 'season breaks'),
    hiatuses: v => array(v, 30, period, 'hiatuses'),
    officialSources: v => array(v, 20, link, 'official sources'),
    references: v => array(v,20,link,'attributed edition references'),
    editionDetails: v => fields(v, {
        creators: names => array(names, 8, name => string(name, 120, 'creator name'), 'edition creators'),
        creatorCredits: credits => array(credits, 8, credit => {
            const {name, role} = shape(credit, ['name', 'role'], 'edition creator')
            return {name:string(name, 120, 'creator name'), ...(role !== undefined && {role:string(role, 64, 'creator role')})}
        }, 'edition creator credits'),
        country: value => {
            if (typeof value !== 'string' || !/^[A-Z]{2}$/.test(value)) invalid('edition country')
            return value
        },
        description: text => string(text, 350, 'edition description'),
        chapterCount: count => {
            if (!Number.isSafeInteger(count) || count < 1 || count > 100000) invalid('edition chapter count')
            return count
        },
        chapterCountBasis: text => choice(text, ['publisher-series-total'], 'edition chapter count basis'),
    }, 'edition details'),
}, 'publication')

function identity(value) {
    return fields(value, {
        id,
        kind: v => choice(v, kinds, 'kind'),
        title,
        developer: v => optional(v, name => string(name, 160, 'developer')),
        aliases: v => array(v, 30, alias, 'aliases'),
        externalRefs: refs,
        localKey: key,
        shared: v => bool(v, 'shared'),
        publication,
    }, 'identity')
}

function trackingText(value, max, field) {
    try { return privateTrackingText(value, max, field) } catch (error) {
        if (error instanceof GameError) invalid(field)
        throw error
    }
}

const gameVersion = v => optional(v, version => {
    shape(version, ['value', 'channel', 'platform'], 'game version')
    return {...fields(version, {value: v => trackingText(string(v, 160, 'version'), 160, 'version'), channel: v => trackingText(string(v, 100, 'channel'), 100, 'channel'),
        platform: v => trackingText(string(v, 100, 'platform'), 100, 'platform')}, 'game version'), value: trackingText(string(version.value, 160, 'version'), 160, 'version')}
})

function tracking(value) {
    return fields(value, {
        status: v => choice(v, ['planning', 'watching', 'reading', 'playing', 'completed', 'paused', 'dropped', 'on-hold', 'repeating'], 'personal status'),
        rating: v => optional(v, n => number(n, 10, 'rating')),
        progress: v => optional(v, n => number(n, 1e9, 'progress')),
        progressVolumes: v => { if (!Number.isInteger(v)) invalid('progressVolumes'); return number(v, 1e6, 'progressVolumes') },
        progressTotal: v => optional(v, n => number(n, 1e9, 'progressTotal')),
        progressUnit: v => choice(v, ['episodes', 'chapters', 'books', 'movie', 'percent'], 'progressUnit'),
        completedChapter: v => optional(v, chapter),
        resumeChapter: v => optional(v, chapter),
        gamePart: v => optional(v, part => {
            const label = trackingText(string(part, 100, 'game part'), 100, 'game part')
            if (/[\\/]|(?:https?|file|ftp):/i.test(label)) invalid('game part')
            return label
        }),
        lastPlayedVersion: gameVersion,
        lastSavedVersion: v => {
            const value = gameVersion(v)
            if (value && Object.values(value).some(field => /[\\/]|\b(?:https?|file|ftp):/i.test(field))) invalid('saved game version')
            return value
        },
        following: v => bool(v, 'following'),
        notes: v => optional(v, note => trackingText(note, 10000, 'progress note')),
        monitoring: v => optional(v, settings => {
            shape(settings, ['releases', 'versions'], 'monitoring')
            return {releases: bool(settings.releases, 'releases'), versions: bool(settings.versions, 'versions')}
        }),
        readingSources: v => array(v, 20, item => {
            const source = link(item)
            if (catalogUrl(source.url)) invalid('reading source')
            return source
        }, 'readingSources'),
    }, 'tracking patch')
}

module.exports = {ApiError, invalid, shape, string, id, key, choice, number, revision, array, identity, tracking, kinds, gameKinds, readingKinds}
