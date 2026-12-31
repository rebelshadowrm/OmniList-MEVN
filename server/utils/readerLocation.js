const {safeReturnUrl}=require('../../shared/companion/v1/private-review.mjs')

// Catalog references remain valid metadata. They can never identify a reader,
// even in old recovery records written before this distinction was enforced.
function catalogUrl(value) {
    try {
        const host = new URL(value).hostname.replace(/\.+$/, '')
        return /(^|\.)anilist\.co$/i.test(host)
    } catch { return false }
}

function readerUrl(value) {
    try {
        if (!safeReturnUrl(value)) return null
        const url = new URL(value)
        if (url.protocol!=='https:' || url.username || url.password || url.port || catalogUrl(url) ||
            !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/i.test(url.hostname) ||
            /\.(?:local|localhost)$/i.test(url.hostname) || /%(?:2f|5c|00)/i.test(url.pathname)) return null
        return url
    } catch { return null }
}

function readerRoute(url) {
    if (!url) return
    if (url.origin==='https://www.webtoons.com') {
        const match = /^(\/[a-z]{2}\/[a-z0-9-]+\/[a-z0-9][a-z0-9-]*)\/(?:([a-z0-9-]+)\/viewer|list)\/?$/i.exec(url.pathname)
        const series = url.searchParams.getAll('title_no'), episodes = url.searchParams.getAll('episode_no')
        if (!match || series.length!==1 || !/^[1-9]\d{0,11}$/.test(series[0]) ||
            (match[2] ? episodes.length!==1 || !/^[1-9]\d{0,11}$/.test(episodes[0]) : episodes.length)) return
        const display = /^(?:(?:s|season-)\d+-)?(?:episode|ep)-(\d+(?:\.\d+)?)(?:-|$)/i.exec(match[2])?.[1]
        return {series:series[0],chapter:display??episodes[0],episode:episodes[0],
            landing:url.origin+match[1]+'/list?title_no='+series[0]}
    }
    if (url.origin==='https://www.viz.com') {
        const match=/^\/shonenjump\/([a-z0-9-]+)-chapter-([1-9]\d{0,7})\/chapter\/[1-9]\d{0,11}\/?$/.exec(url.pathname)
        if (!match || url.hash || url.search && url.search!=='?action=read') return
        return {series:match[1],chapter:match[2],landing:url.origin+'/shonenjump/chapters/'+match[1]}
    }
    if (url.origin==='https://mangak.io' && url.pathname.startsWith('/titles/')) {
        if (url.search||url.hash) return
        const match=/^\/titles\/([a-z0-9]{8}-[a-z0-9][a-z0-9_-]{0,170})(?:\/([a-z0-9]{8}-(?:vol-\d+-)?(?:chapter-|ch-|extra-|chaper-(?=[0-9]+(?:[.][0-9]+)?\/?$))([a-z0-9._-]+)))?\/?$/i.exec(url.pathname)
        if (!match) return
        return {series:match[1],chapter:match[3],token:match[2],landing:url.origin+'/titles/'+match[1]}
    }
    if (['mangak.io','mangabuddy.com'].includes(url.hostname)) {
        const match=/^\/((?:manga\/)?([a-z0-9][a-z0-9_-]{0,179}))(?:\/((?:vol-\d+-)?(?:chapter-|ch-|extra-|chaper-(?=[0-9]+(?:[.][0-9]+)?\/?$))([a-z0-9._-]+)))?\/?$/i.exec(url.pathname)
        if (!match) return
        return {series:match[2],chapter:match[4],token:match[3],landing:url.origin+'/'+match[1]}
    }
}

// Never follow the submitted URL. Match reader semantics and the selected
// chapter to the stored recipe or a known, unambiguous reader path.
function positionMatches(value,chapter,{origin,series,pattern,chapterPattern}={}) {
    const url=readerUrl(value)
    if (!url || origin && url.origin!==origin || typeof chapter!=='string' || !chapter.trim()) return false
    const route=readerRoute(url)
    if (route) {
        if (series && route.series!==series) return false
        return Boolean(route.chapter && [route.token,route.chapter,route.episode].includes(chapter))
    }
    if (['www.webtoons.com','www.viz.com'].includes(url.hostname)) return false
    const recipe=pattern??chapterPattern
    if (series && recipe) {
        try {
            require('./readingResumeInput').readingResume({source:{origin:url.origin,series,pattern:recipe},url:value,chapter})
            return true
        } catch { return false }
    }
    const match=/\/((?:chapter|ch|episode)[-_/]([0-9]+(?:\.[0-9]+)?))\/?$/i.exec(url.pathname)
    return Boolean(match && (match[1]===chapter || match[2]===chapter) &&
        (!series || url.pathname.split('/').includes(series)))
}

function landingFor(source) {
    const url=readerUrl(source?.resumeUrl)
    if (!url) return
    const route=readerRoute(url)
    if (route && (!source.series || source.series===route.series)) return route.landing
    const supplied=readerUrl(source.seriesUrl)
    if (supplied && supplied.origin===url.origin && !supplied.search && !supplied.hash &&
        source.series && supplied.pathname.split('/').includes(source.series) &&
        url.pathname.startsWith(supplied.pathname.replace(/\/$/,'')+'/')) return supplied.href
}

const readerSource = row => !catalogUrl(row.capture?.origin) && !catalogUrl(row.capture?.resumeUrl)
const sourceForWork = (row,id) => readerSource(row) && (!row.mediaId || String(row.mediaId)===String(id))
module.exports={catalogUrl,readerUrl,readerRoute,positionMatches,landingFor,readerSource,sourceForWork}
