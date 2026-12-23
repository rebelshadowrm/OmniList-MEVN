const {invalid, shape, string} = require('./companionInput')
const {catalogUrl} = require('./readerLocation')

const capture = '([^/]+)'
const chapterToken = /^(?=.*[\p{L}\p{N}])[\p{L}\p{M}\p{N} ._-]+$/u
const literalPath = /^\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]*$/i
const isReadingChapter = value => typeof value === 'string' && value === value.trim() && value.length <= 64 && chapterToken.test(value)

function checkedOrigin(value) {
    const text = string(value, 253, 'source origin')
    let parsed
    try { parsed = new URL(text) } catch { invalid('source origin') }
    if (catalogUrl(parsed) || parsed.origin !== text || parsed.protocol !== 'https:' || parsed.port || parsed.username || parsed.password ||
        !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/i.test(parsed.hostname) || /\.(?:local|localhost)$/i.test(parsed.hostname)) invalid('source origin')
    return text
}

function checkedPattern(value) {
    const pattern = string(value, 400, 'source pattern')
    const [prefix, middle, suffix, ...rest] = pattern.split(capture)
    if (rest.length || !/^\^\/(?:[a-z0-9_-]+\/)*$/i.test(prefix) || !middle || !suffix) invalid('source pattern')
    const optional = middle.startsWith('(?:')
    if (!literalPath.test(optional ? middle.slice(3) : middle) ||
        !(optional ? [')?$', ')?/?$'].includes(suffix) : ['$', '/?$'].includes(suffix))) invalid('source pattern')
    return pattern
}

function readingResume(value) {
    const input = shape(value, ['source', 'chapter', 'url', 'alternateUrl'], 'reading resume')
    const source = shape(input.source, ['origin', 'series', 'pattern'], 'resume source')
    const origin = checkedOrigin(source.origin)
    const series = string(source.series, 180, 'source series')
    if (!/^[a-z0-9][a-z0-9_-]*$/i.test(series)) invalid('source series')
    const viz = origin === 'https://www.viz.com' && source.pattern === 'viz-shonen-jump'
    const pattern = viz ? source.pattern : checkedPattern(source.pattern)
    const chapter = string(input.chapter, 64, 'chapter token')
    if (chapter !== input.chapter || !isReadingChapter(chapter)) invalid('chapter token')
    const url = string(input.url, 2048, 'reading resume URL')
    let parsed
    try { parsed = new URL(url) } catch { invalid('reading resume URL') }
    if (parsed.href !== url || parsed.origin !== origin || parsed.username || parsed.password || parsed.hash || url.includes('#') ||
        (url.includes('?') && !(viz && parsed.search === '?action=read')) || /%(?:2f|5c|00)/i.test(parsed.pathname)) invalid('reading resume URL')
    const matches = viz ? /^\/shonenjump\/([a-z0-9-]+)-chapter-([1-9]\d{0,7})\/chapter\/[1-9]\d{0,11}\/?$/.exec(parsed.pathname)
        : new RegExp(pattern, 'i').exec(parsed.pathname)
    if (matches?.[1] !== series || !matches[2]) invalid('source path')
    try {
        if (decodeURIComponent(matches[2]) !== chapter) invalid('source chapter token')
    } catch { invalid('source chapter token') }
    let alternateUrl
    if (input.alternateUrl !== undefined) {
        alternateUrl = string(input.alternateUrl, 2048, 'alternate reader URL')
        let alternate
        try { alternate = new URL(alternateUrl) } catch { invalid('alternate reader URL') }
        checkedOrigin(alternate.origin)
        if (viz || alternate.href !== alternateUrl || alternate.hostname === parsed.hostname || alternate.username || alternate.password ||
            alternateUrl.includes('?') || alternateUrl.includes('#') || alternate.pathname !== parsed.pathname) invalid('host-only alternate reader URL')
    }
    return {source:{origin, series, pattern}, chapter, url, ...(alternateUrl && {alternateUrl})}
}

module.exports = {isReadingChapter,readingResume,checkedPattern}
