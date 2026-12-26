const {array, choice, id, invalid, revision, shape, string} = require('./companionInput')
const {readerUrl,readerRoute,positionMatches,landingFor} = require('./readerLocation')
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
    const url = readerUrl(rawUrl)
    if (!url) invalid('resume URL')
    return url
}

function sameSeries(url, chapter, origin, series, pattern) {
    if (!series || url.origin !== origin || /%(?:2f|5c|00)/i.test(url.pathname)) return false
    const known = readerRoute(url)
    if (known) return series===known.series && (chapter===null || positionMatches(url.href,chapter,{origin,series}))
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

function source(value, observed, maxPositions) {
    shape(value, ['resumeUrl', 'series', 'seriesUrl', 'chapterPattern', 'observations'], 'reading source')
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
    const known = readerRoute(url)
    if (known && (series && known.series!==series || observed.resumeChapter && !positionMatches(resumeUrl,observed.resumeChapter))) {
        invalid('current chapter location')
    }
    if (known && currentMatches) structured.series = series
    if (value.seriesUrl !== undefined) {
        const seriesUrl = resumeLocation(value.seriesUrl)
        if (seriesUrl.origin!==origin || seriesUrl.href!==landingFor(value)) invalid('series page')
        structured.seriesUrl=seriesUrl.href
    }
    let observations
    if (value.observations !== undefined) {
        if (!currentMatches) invalid('current series location')
        observations = array(value.observations, maxPositions, observation, 'source observations')
        for (const event of observations) validateSeriesObservation(event, {origin, series, pattern})
        structured.series = series
    }
    return {resumeUrl, origin, ...structured, ...(observations && {observations})}
}

function capture(value,maxPositions=50) {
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
        source:source(value.source, observed,maxPositions), progress:observed}
}

function request(value) {
    shape(value, ['savedWorkRevision', 'allowProviders', 'queueProviders', 'importId','totalEntries','batchNumber','totalBatches','captures', 'expected'], 'reading batch')
    const numbered = value.batchNumber !== undefined || value.totalBatches !== undefined
    if (numbered && (!Number.isSafeInteger(value.batchNumber) || !Number.isSafeInteger(value.totalBatches) ||
        value.batchNumber < 1 || value.batchNumber > value.totalBatches || value.totalBatches > 100000)) invalid('batch number')
    if (value.queueProviders !== undefined && (value.queueProviders !== true || value.savedWorkRevision !== 1 ||
        value.allowProviders || value.expected)) invalid('background catalog lookup')
    if (value.allowProviders !== undefined && typeof value.allowProviders !== 'boolean') invalid('provider search permission')
    const captures = array(value.captures, maxCaptures, row=>capture(row,value.importId?10000:50), 'reading captures')
    if (!captures.length || new Set(captures.map(item => item.sourceKey)).size !== captures.length) invalid('distinct reading captures')
    const savedWorkRevision = value.savedWorkRevision === undefined ? undefined :
        choice(value.savedWorkRevision, [1], 'saved work revision')
    if (value.importId !== undefined || value.totalEntries !== undefined) {
        if (!numbered || !value.queueProviders || !/^[a-f0-9-]{36}$/.test(value.importId) ||
            typeof value.importId !== 'string' || !Number.isSafeInteger(value.totalEntries) ||
            value.totalEntries < value.totalBatches || value.totalEntries > 50*value.totalBatches ||
            captures.length>50 || captures.some(row=>row.source.origin!==captures[0].source.origin)) invalid('reading import')
        for (const row of captures) {
            const labels=[row.progress.completedChapter,row.progress.resumeChapter,
                ...(row.source.observations??[]).map(event=>event.resumeChapter)]
            const positive=labels.some(label=>Number(/^(?:[a-z0-9]{8}-)?(?:vol-\d+-)?(?:ch(?:apter)?[ ._-]*)?(\d+(?:\.\d+)?)(?:$|[-_])/i.exec(label??'')?.[1])>0)
            row.status = positive ? 'reading' : 'planning'
        }
    }
    let expected
    if (value.expected !== undefined) {
        if (!savedWorkRevision || value.allowProviders || value.expected?.length!==captures.length) invalid('match preview')
        expected=array(value.expected,50,(entry,i)=>{
            const row=shape(entry,['sourceKey','mediaId','trackingId','mediaRevision','sourceRevision','positionsOnly'],'match preview')
            if (row.sourceKey!==captures[i].sourceKey) invalid('match source')
            if (row.positionsOnly!==undefined && (row.positionsOnly!==true || !row.trackingId ||
                !captures[i].source.observations?.length)) invalid('existing reader positions')
            return {sourceKey:row.sourceKey,mediaId:id(row.mediaId),trackingId:row.trackingId===null?null:id(row.trackingId),
                ...(row.positionsOnly && {positionsOnly:true}),
                mediaRevision:revision(row.mediaRevision),sourceRevision:revision(row.sourceRevision)}
        },'match preview')
    }
    return {...(savedWorkRevision && {savedWorkRevision}), allowProviders:value.allowProviders === true,
        ...(value.importId && {importId:value.importId,totalEntries:value.totalEntries}),
        ...(numbered && {batchNumber:value.batchNumber,totalBatches:value.totalBatches}),
        ...(value.queueProviders && {queueProviders:true}), captures, ...(expected && {expected})}
}

module.exports = {request, sourceKey, observation, validateSeriesObservation}
