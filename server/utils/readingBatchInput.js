const {array, choice, invalid, shape, string} = require('./companionInput')
const {isReadingChapter, readingResume} = require('./readingResumeInput')
const {comics, publicText, titleKey} = require('./readingTitle')

const maxCaptures = 1000

function sourceKey(value) {
    if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) invalid('reading source key')
    return value
}

function progress(value = {}) {
    shape(value, ['resumeChapter', 'completedChapter', 'observedAt'], 'reading progress')
    const result = {}
    for (const field of ['resumeChapter', 'completedChapter']) {
        if (value[field] === undefined) continue
        if (!isReadingChapter(value[field])) invalid(field)
        result[field] = value[field]
    }
    if (value.observedAt !== undefined) {
        const date = new Date(typeof value.observedAt === 'string' ? value.observedAt : NaN)
        if (!Number.isFinite(+date) || date.toISOString() !== value.observedAt) invalid('observation timestamp')
        result.observedAt = date.toISOString()
    }
    return result
}

function source(value, observed) {
    shape(value, ['resumeUrl', 'series', 'chapterPattern'], 'reading source')
    const resumeUrl = string(value.resumeUrl, 2048, 'resume URL')
    let url
    try { url = new URL(resumeUrl) } catch { invalid('resume URL') }
    if (resumeUrl !== value.resumeUrl || /[\s\\]/u.test(resumeUrl) || url.protocol !== 'https:' ||
        url.port || url.username || url.password ||
        !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/i.test(url.hostname) ||
        /\.(?:local|localhost)$/i.test(url.hostname)) invalid('resume URL')
    const origin = url.origin
    const series = value.series === undefined ? undefined : string(value.series, 180, 'source series')
    const pattern = value.chapterPattern === undefined ? undefined : string(value.chapterPattern, 400, 'chapter pattern')
    if (series && pattern && observed.resumeChapter) {
        try {
            readingResume({source:{origin, series, pattern}, url:resumeUrl, chapter:observed.resumeChapter})
            return {resumeUrl, origin, series, chapterPattern:pattern}
        } catch (error) {
            if (error.code !== 'invalid_request') throw error
        }
    }
    return {resumeUrl, origin}
}

function capture(value) {
    shape(value, ['sourceKey', 'title', 'aliases', 'creators', 'synopsis', 'medium', 'source', 'progress'], 'reading capture')
    const title = publicText(value.title)
    const seen = new Set([titleKey(title)])
    const aliases = array(value.aliases ?? [], 4, item => publicText(item), 'reading aliases').filter(alias => {
        const key = titleKey(alias)
        if (seen.has(key)) return false
        seen.add(key)
        return true
    })
    const creators = array(value.creators ?? [], 8, value => {
        const {name, role} = shape(value, ['name', 'role'], 'reading creator')
        return {name:publicText(name, 120), ...(role !== undefined && {role:publicText(role, 64)})}
    }, 'reading creators')
    const observed = progress(value.progress)
    let synopsis
    if (value.synopsis !== undefined) {
        if (typeof value.synopsis !== 'string' || value.synopsis.length > 2000) invalid('reading synopsis')
        synopsis = string(value.synopsis.replace(/[\t\r\n]+/g, ' '), 2000, 'reading synopsis')
    }
    return {sourceKey:sourceKey(value.sourceKey), title, aliases, creators,
        ...(value.medium !== undefined && {medium:choice(value.medium, comics, 'reading medium')}),
        ...(synopsis && {synopsis}),
        source:source(value.source, observed), progress:observed}
}

function request(value) {
    shape(value, ['allowProviders', 'captures'], 'reading batch')
    if (value.allowProviders !== undefined && typeof value.allowProviders !== 'boolean') invalid('provider search permission')
    const captures = array(value.captures, maxCaptures, capture, 'reading captures')
    if (!captures.length || new Set(captures.map(item => item.sourceKey)).size !== captures.length) invalid('distinct reading captures')
    return {allowProviders:value.allowProviders === true, captures}
}

module.exports = {request, sourceKey}
