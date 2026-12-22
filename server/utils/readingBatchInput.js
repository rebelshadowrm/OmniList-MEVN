const {array, choice, invalid, shape, string} = require('./companionInput')
const {isReadingChapter, readingResume} = require('./readingResumeInput')
const {catalogTitleLimit, comics, publicAliases, publicText} = require('./readingTitle')

const maxCaptures = 1000

function sourceKey(value) {
    if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) invalid('reading source key')
    return value
}

function observationTime(value) {
    const date = new Date(typeof value === 'string' ? value : NaN)
    if (!Number.isFinite(+date) || date.toISOString() !== value) invalid('observation timestamp')
    return date.toISOString()
}

function progress(value = {}) {
    shape(value, ['resumeChapter', 'completedChapter', 'observedAt'], 'reading progress')
    const result = {}
    for (const field of ['resumeChapter', 'completedChapter']) {
        if (value[field] === undefined) continue
        if (value[field] !== null && !isReadingChapter(value[field])) invalid(field)
        result[field] = value[field]
    }
    if (value.observedAt !== undefined) {
        result.observedAt = observationTime(value.observedAt)
    }
    return result
}

function resumeLocation(rawUrl) {
    const resumeUrl = string(rawUrl, 2048, 'resume URL')
    let url
    try { url = new URL(resumeUrl) } catch { invalid('resume URL') }
    if (resumeUrl !== rawUrl || /[\s\\]/u.test(resumeUrl) || url.protocol !== 'https:' ||
        url.port || url.username || url.password ||
        !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/i.test(url.hostname) ||
        /\.(?:local|localhost)$/i.test(url.hostname)) invalid('resume URL')
    return url
}

function sameSeries(url, chapter, origin, series, pattern) {
    if (!series || url.origin !== origin || /%(?:2f|5c|00)/i.test(url.pathname)) return false
    if (origin === 'https://mangak.io') {
        const parsed = /^\/([a-z0-9][a-z0-9_-]{0,179})(?:\/((?:vol-\d+-)?(?:chapter-|ch-|extra-)[a-z0-9._-]+))?\/?$/i.exec(url.pathname)
        return Boolean(parsed && parsed[1] === series && (chapter === null || parsed[2]))
    }
    // The recipe validator accepts only the exact optional VIZ reader query.
    // Other recipes and fragments remain ineligible for structured events.
    if (!pattern || chapter === null || url.hash) return false
    try {
        readingResume({source:{origin, series, pattern}, url:url.href, chapter})
        return true
    } catch (error) {
        if (error.code !== 'invalid_request') throw error
        return false
    }
}

function observation(value) {
    shape(value, ['resumeUrl', 'resumeChapter', 'observedAt'], 'source observation')
    const chapter = value.resumeChapter
    if (chapter !== null && !isReadingChapter(chapter)) invalid('source observation chapter')
    resumeLocation(value.resumeUrl)
    return {resumeUrl:value.resumeUrl, resumeChapter:chapter, observedAt:observationTime(value.observedAt)}
}

function validateSeriesObservation(event, {origin, series, pattern}) {
    if (!sameSeries(resumeLocation(event.resumeUrl), event.resumeChapter, origin, series, pattern)) {
        invalid('same-series observation')
    }
}

function source(value, observed) {
    shape(value, ['resumeUrl', 'series', 'chapterPattern', 'observations'], 'reading source')
    const url = resumeLocation(value.resumeUrl)
    const {origin} = url
    const resumeUrl = value.resumeUrl
    const series = value.series === undefined ? undefined : string(value.series, 180, 'source series')
    const pattern = value.chapterPattern === undefined ? undefined : string(value.chapterPattern, 400, 'chapter pattern')
    let structured = {}
    if (series && pattern && observed.resumeChapter) {
        try {
            readingResume({source:{origin, series, pattern}, url:resumeUrl, chapter:observed.resumeChapter})
            structured = {series, chapterPattern:pattern}
        } catch (error) {
            if (error.code !== 'invalid_request') throw error
        }
    }
    const currentMatches = sameSeries(url, observed.resumeChapter ?? null, origin, series, pattern)
    if (origin === 'https://mangak.io' && currentMatches) structured.series = series
    let observations
    if (value.observations !== undefined) {
        if (!currentMatches) invalid('current series location')
        observations = array(value.observations, 50, observation, 'source observations')
        for (const event of observations) validateSeriesObservation(event, {origin, series, pattern})
        structured.series = series
    }
    return {resumeUrl, origin, ...structured, ...(observations && {observations})}
}

function capture(value) {
    shape(value, ['sourceKey', 'title', 'aliases', 'creators', 'synopsis', 'medium', 'status', 'source', 'progress'], 'reading capture')
    const title = publicText(value.title, catalogTitleLimit)
    const aliases = publicAliases(value.aliases ?? [], title)
    const publicCreators = value.creators ?? []
    if (!Array.isArray(publicCreators)) invalid('reading creators')
    const creators = publicCreators.map(value => {
        const {name, role} = shape(value, ['name', 'role'], 'reading creator')
        return {name:publicText(name, 120), ...(role !== undefined && {role:publicText(role, 64)})}
    })
    const distinctCreators = [...new Map(creators.map(credit => [
        credit.name.normalize('NFKC').toLowerCase() + '|' + (credit.role ?? '').normalize('NFKC').toLowerCase(), credit,
    ])).values()]
    const observed = progress(value.progress)
    let synopsis
    if (value.synopsis !== undefined) {
        if (typeof value.synopsis !== 'string' || value.synopsis.length > 4000) invalid('reading synopsis')
        synopsis = string(value.synopsis.replace(/[\t\r\n]+/g, ' '), 4000, 'reading synopsis')
    }
    return {sourceKey:sourceKey(value.sourceKey), title, aliases, creators:distinctCreators,
        ...(value.medium !== undefined && {medium:choice(value.medium, comics, 'reading medium')}),
        ...(value.status !== undefined && {status:choice(value.status, ['planning','reading','completed','on-hold','dropped','repeating'], 'reading status')}),
        ...(synopsis && {synopsis}),
        source:source(value.source, observed), progress:observed}
}

function request(value) {
    shape(value, ['savedWorkRevision', 'allowProviders', 'captures'], 'reading batch')
    if (value.allowProviders !== undefined && typeof value.allowProviders !== 'boolean') invalid('provider search permission')
    const captures = array(value.captures, maxCaptures, capture, 'reading captures')
    if (!captures.length || new Set(captures.map(item => item.sourceKey)).size !== captures.length) invalid('distinct reading captures')
    const savedWorkRevision = value.savedWorkRevision === undefined ? undefined :
        choice(value.savedWorkRevision, [1], 'saved work revision')
    return {...(savedWorkRevision && {savedWorkRevision}), allowProviders:value.allowProviders === true, captures}
}

module.exports = {request, sourceKey, observation, validateSeriesObservation}
