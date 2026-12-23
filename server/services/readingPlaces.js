const {ReadingRecovery,ReadingObservation} = require('../models/companion')
const Item = require('../models/mediaListItem')
const Entity = require('../models/catalogEntity')
const {ApiError} = require('../utils/companionInput')
const {chapterNumber} = require('../utils/readingPosition')
const {readerSource,sourceForWork,catalogUrl,positionMatches} = require('../utils/readerLocation')

const fields = 'trackingId mediaId sourceKey sourceRevision capture.origin capture.series capture.pattern capture.resumeUrl capture.resumeChapter capture.chosenAt capture.progress.observedAt resolution reviewBatchId'

function exactResume(item) {
    const state = item.privateExactResume ?? {}
    const sourceRevision = state.revision ?? 0
    if (!state.resume || catalogUrl(state.resume.url)) return {state:'unmatched',sourceRevision,resume:null}
    const stale = state.stale || state.mediaId !== String(item.catalogEntityId ?? item.mediaIdentityId) ||
        state.resume.chapter !== (item.companion?.resumeChapter ?? null) ||
        state.completedChapter !== (item.companion?.completedChapter ?? null) ||
        state.progress !== (item.progress >= 0 ? item.progress : null)
    const resume={...state.resume}
    if (catalogUrl(resume.alternateUrl)) delete resume.alternateUrl
    return stale ? {state:'stale',sourceRevision,resume:null} : {state:'exact',sourceRevision,resume}
}

// A recent observation is not necessarily the owner's chosen place. In particular,
// a manual correction may no longer have any corresponding URL at all.
function currentPlace(item, sources) {
    const chapter = item.companion?.resumeChapter ?? null
    const matching = sources.filter(row => readerSource(row) && positionMatches(row.capture?.resumeUrl,chapter,row.capture) &&
        (row.capture.resumeChapter ?? null) === chapter)
    const selected = matching.find(row => row.sourceKey === item.companion?.resumeSourceKey)
    const source = selected ?? matching[0]
    return source && {url:source.capture.resumeUrl,chapter}
}

async function overview(owner, items) {
    const sources = await ReadingRecovery.find({owner,trackingId:{$in:items.map(item=>item._id)}})
        .sort({'capture.progress.observedAt':-1,_id:-1}).select(fields).lean()
    const byId = new Map(items.map(item=>[String(item._id),item]))
    const byTracking = new Map()
    for (const row of sources) {
        const key = String(row.trackingId)
        const item=byId.get(key)
        if (!item || !sourceForWork(row,item.catalogEntityId??item.mediaIdentityId)) continue
        if (!byTracking.has(key)) byTracking.set(key,[])
        byTracking.get(key).push(row)
    }
    const works = await Entity.find({_id:{$in:[...byTracking.keys()].map(id=>byId.get(id)?.catalogEntityId).filter(Boolean)},
        provisionalOwner:null,mergedInto:null}).select('publication.status publication.editionDetails.chapterCount snapshot.status snapshot.chapters').lean()
    const byWork = new Map(works.map(work=>[String(work._id),work]))
    const result = new Map()
    for (const [id,rows] of byTracking) {
        const item = byId.get(id)
        if (!item) continue
        const work = byWork.get(String(item.catalogEntityId))
        const place = currentPlace(item,rows)
        const review = rows.some(row=>row.resolution==='ambiguous')
        const unresolved = rows.find(row=>row.resolution!=='identified')
        const chapterCount = work?.publication?.editionDetails?.chapterCount ?? work?.snapshot?.chapters ??
            (item.progressUnit==='chapters' ? item.progressTotal : null)
        const published = work?.publication?.status ?? work?.snapshot?.status
        const completedChapter = item.companion?.completedChapter ?? null
        result.set(id,{order:result.size,...place,sourceCount:rows.length,completedChapter,
            resumeChapter:item.companion?.resumeChapter ?? null,
            chapterCount:Number.isSafeInteger(chapterCount)&&chapterCount>0 ? chapterCount : null,
            publishedComplete:['finished','completed'].includes(String(published).toLowerCase()),
            position:chapterNumber(item.companion?.resumeChapter),
            resolution:review ? 'ambiguous' : unresolved ? unresolved.resolution ?? 'unknown' : 'identified', review})
    }
    return result
}

async function positions(owner, binding, after) {
    if (!binding) throw new ApiError(404,'not_found','Reading entry not found.')
    const {trackingId,mediaId,trackingRevision} = binding
    const rows = await ReadingRecovery.find({owner,trackingId}).sort({'capture.progress.observedAt':-1,_id:-1}).select(fields).lean()
    const item = await Item.findOne({user:owner,_id:trackingId}).select('+companion').lean()
    if (!item) throw new ApiError(404,'not_found','Reading entry not found.')
    const byKey = new Map(rows.filter(row=>sourceForWork(row,mediaId)).map(row=>[row.sourceKey,row]))
    const events = await ReadingObservation.find({owner,sourceKey:{$in:[...byKey.keys()]},...(after && {_id:{$lt:after}})})
        .sort({_id:-1}).limit(51).select('sourceKey eventKey resumeUrl resumeChapter observedAt').lean()
    const page = events.slice(0,50)
    return {ownerId:String(owner),mediaId,trackingId,trackingRevision,resume:currentPlace(item,[...byKey.values()]) ?? null,
        entries:page.filter(e=>!catalogUrl(e.resumeUrl)).map(({sourceKey,eventKey,resumeUrl,resumeChapter,observedAt})=>({
            sourceKey,sourceRevision:byKey.get(sourceKey).sourceRevision ?? 0,eventKey,resumeUrl,
            resumeChapter:resumeChapter ?? null,observedAt})),next:events.length>50?String(page.at(-1)._id):null}
}

module.exports = {overview,positions,currentPlace,fields,exactResume,readerSource}
