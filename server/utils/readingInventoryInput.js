const {array,choice,id,invalid,shape,string,tracking} = require('./companionInput')
const {isReadingChapter} = require('./readingResumeInput')
const {catalogUrl} = require('./readerLocation')

const availability = ['exact-verified','replacement-review','definite-missing','inaccessible','unchecked']

function readerUrl(value) {
    const text = string(value,2048,'reader URL')
    let url
    try { url = new URL(text) } catch { invalid('reader URL') }
    if (catalogUrl(url) || url.protocol !== 'https:' || url.port || url.username || url.password ||
        !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/i.test(url.hostname) || /\.(?:local|localhost)$/i.test(url.hostname)) invalid('reader URL')
    return text
}

function inventoryRow(value) {
    const row = shape(value,['sourceKey','mediaId','resolution','title','origin','series','pattern','observations','resumeChapter','personal'],'reading inventory row')
    if (typeof row.sourceKey !== 'string' || !/^[a-f\d]{64}$/.test(row.sourceKey)) invalid('opaque reading source key')
    if (row.resolution !== undefined && (row.mediaId != null || (typeof row.resolution!=='string' || !/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/u.test(row.resolution)))) invalid('reading resolution')
    const origin = readerUrl(row.origin)
    if (new URL(origin).origin !== origin) invalid('reader origin')
    const observations = array(row.observations,40,input => {
        const item = shape(input,['url','alternateUrl','chapter','episodeId','displayChapter','availability'],'observed chapter')
        const url = readerUrl(item.url)
        if (new URL(url).origin !== origin) invalid('observed source origin')
        const alternateUrl = item.alternateUrl === undefined ? undefined : readerUrl(item.alternateUrl)
        const original = new URL(url)
        if (alternateUrl) {
            const alternate = new URL(alternateUrl)
            if (alternate.hostname === original.hostname || alternate.pathname !== original.pathname ||
                alternate.search !== original.search || alternate.hash !== original.hash) invalid('host-only rewrite')
        }
        for (const field of ['chapter','episodeId','displayChapter']) if (item[field] != null && !isReadingChapter(item[field])) invalid(field)
        return {url,...(alternateUrl && {alternateUrl}),chapter:item.chapter ?? null,episodeId:item.episodeId ?? null,
            displayChapter:item.displayChapter ?? null,availability:choice(item.availability,availability,'link availability')}
    },'observations')
    if (!observations.length) invalid('observations')
    if (row.resumeChapter !== undefined && (!isReadingChapter(row.resumeChapter) ||
        !observations.some(item => (item.displayChapter ?? (!item.episodeId ? item.chapter : null)) === row.resumeChapter))) invalid('reviewed resume chapter')
    const personal = row.personal === undefined ? undefined : tracking(shape(row.personal,
        ['status','rating','progress','completedChapter','resumeChapter'],'initial inventory reading fields'))
    return {sourceKey:row.sourceKey,...(row.resolution && {resolution:row.resolution}),...(row.mediaId != null && {mediaId:id(row.mediaId)}),...(personal && {personal}),capture:{
        title:string(row.title,500,'title'),origin,series:string(row.series,300,'series key'),
        ...(row.pattern && {pattern:string(row.pattern,500,'source pattern')}),observations,
        ...(row.resumeChapter && {resumeChapter:row.resumeChapter}),
    }}
}

module.exports = {inventoryRow}
