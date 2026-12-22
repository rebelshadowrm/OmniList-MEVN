const {Types} = require('mongoose')
const Item = require('../models/mediaListItem')
const Entity = require('../models/catalogEntity')
const {ReadingRecovery,ReadingObservation,Change} = require('../models/companion')
const Batch = require('../models/readingBatch')
const {readingKinds} = require('../utils/companionInput')
const {exactResume} = require('./readingPlaces')

const pageSize = 50
const workId = item => item.catalogEntityId ?? item.mediaIdentityId

// Return pointers to the current review, never all of an account's batch receipts.
// Observations outside the capture are available via the existing history endpoint.
function sourceView(row, item, identified) {
    const {sourceKey, capture, sourceRevision = 0, resolution, reviewBatchId} = row
    const chapter = capture.resumeChapter ?? capture.progress?.resumeChapter ?? null
    const selected = item.companion?.resumeSourceKey === sourceKey
    return {sourceKey, sourceRevision, resolution:resolution ?? (identified ? 'identified' : 'unknown'),
        selected, title:capture.title, url:capture.resumeUrl, chapter, observedAt:capture.progress?.observedAt,
        ...(resolution === 'ambiguous' && reviewBatchId && {batchId:String(reviewBatchId)}),
        positions:[...(capture.observations ?? []).flatMap(({url, alternateUrl, displayChapter, chapter, episodeId}) =>
            [url,alternateUrl].filter(Boolean).map(url=>({url,chapter:displayChapter ?? (episodeId ? null : chapter) ?? null}))),
        ...row.recent]}
}

async function browserReadingPage(owner, after) {
    const user = new Types.ObjectId(owner)
    // Start from active list records, then require an actual source on the same
    // owner and tracking ID. A deleted title or a title alone cannot be a link.
    const items = await Item.aggregate([
        {$match:{user, mediaType:{$in:readingKinds}, ...(after && {_id:{$gt:new Types.ObjectId(after)}})}},
        {$sort:{_id:1}},
        {$project:{catalogEntityId:1,mediaIdentityId:1,mediaType:1,status:1,title:1,entityRef:1,privateExactResume:1,
            progress:1,'companion.resumeChapter':1,'companion.completedChapter':1,'companion.resumeSourceKey':1}},
        {$lookup:{from:ReadingRecovery.collection.name,let:{tracking:'$_id'},pipeline:[
            {$match:{owner:user,$expr:{$eq:['$trackingId','$$tracking']}}},
            {$lookup:{from:ReadingObservation.collection.name,let:{key:'$sourceKey'},pipeline:[
                {$match:{owner:user,$expr:{$eq:['$sourceKey','$$key']}}},{$sort:{_id:-1}},{$limit:10},
                {$project:{_id:0,url:'$resumeUrl',chapter:'$resumeChapter'}},
            ],as:'recent'}},
            {$project:{sourceKey:1,sourceRevision:1,resolution:1,reviewBatchId:1,recent:1,'capture.title':1,'capture.resumeUrl':1,
                'capture.resumeChapter':1,'capture.progress':1,'capture.observations':1}},
        ],as:'sources'}},
        {$match:{$or:[{'sources.0':{$exists:true}},{'privateExactResume.resume':{$exists:true}}]}},
        {$limit:pageSize+1},
    ])
    const page = items.slice(0,pageSize)
    const works = await Entity.find({_id:{$in:page.map(workId).filter(Boolean)},kind:{$in:readingKinds},
        mergedInto:null,provisionalOwner:null}).select('title overrides.title kind workState').lean()
    const byId = new Map(works.map(work=>[String(work._id),work]))
    const rows = []
    for (const item of page) {
        const mediaId = String(workId(item)), trackingId = String(item._id)
        const work = byId.get(mediaId)
        if (!work) continue
        const identified = work.workState !== 'details-under-review'
        const exact = exactResume(item)
        const sources = item.sources.map(row=>sourceView(row,item,identified))
        if (exact.state === 'exact') sources.push({sourceKey:'exact:'+trackingId,sourceRevision:exact.sourceRevision,
            resolution:'identified',url:exact.resume.url,chapter:exact.resume.chapter,
            positions:exact.resume.alternateUrl?[{url:exact.resume.alternateUrl,chapter:exact.resume.chapter}]:[]})
        if (!sources.length) continue
        const ref = item.entityRef
        const anilist = work.kind === 'MANGA' && ref?.provider === 'ANILIST' && ref.domain === work.kind &&
            /^[1-9]\d{0,9}$/.test(ref.externalId) && Number(ref.externalId)<=2147483647
        rows.push({mediaId,trackingId,kind:work.kind,title:work.overrides?.title ?? work.title,
            status:item.status,resumeChapter:item.companion?.resumeChapter ?? null,
            selectedSourceKey:item.companion?.resumeSourceKey ?? null,identified,sources,
            ...(anilist && {anilistId:ref.externalId})})
    }
    return {ownerId:String(owner),rows,next:items.length>pageSize?String(page.at(-1)._id):null}
}

// Conflicts need neither the entire shelf nor a separate transaction for every
// ambiguous title. The active recovery pointer supersedes earlier batch receipts.
async function browserDecisions(owner, after) {
    const matches = await ReadingRecovery.find({owner,resolution:'ambiguous',reviewBatchId:{$ne:null},
        ...(after && {sourceKey:{$gt:after}})}).sort('sourceKey').limit(pageSize+1)
        .select('sourceKey trackingId reviewBatchId').lean()
    const page = matches.slice(0,pageSize)
    const rows = []
    let unavailable = 0
    if (!page.length) return {ownerId:owner,rows,next:null}
    const keys = page.map(row=>row.sourceKey), batches = page.map(row=>row.reviewBatchId)
    const ids = page.map(row=>row.trackingId)
    const [active,tracking,items,candidates] = await Promise.all([
        Batch.aggregate([
            {$match:{owner:new Types.ObjectId(owner),savedWorkRevision:1,_id:{$in:batches}}},
            {$project:{rows:{$filter:{input:'$rows',as:'row',cond:{$in:['$$row.capture.sourceKey',keys]}}}}},
            {$project:{'rows.capture':1,'rows.outcome':1}},
        ]),
        Change.find({owner,type:'tracking',resourceId:{$in:ids},deleted:{$ne:true}})
            .select('resourceId sequence value.media.id value.media.revision value.media.workState').lean(),
        Item.find({user:owner,_id:{$in:ids},mediaType:{$in:readingKinds}}).select('catalogEntityId +mediaIdentityId').lean(),
        Batch.Candidate.find({owner,batchId:{$in:batches},sourceKey:{$in:keys}})
            .select('batchId sourceKey choiceId selection.item.identity').lean(),
    ])
    const byKey = new Map(active.flatMap(batch=>batch.rows.map(row=>[batch._id+'|'+row.capture.sourceKey,row])))
    const changes = new Map(tracking.map(item=>[String(item.resourceId),item]))
    const byTracking = new Map(items.map(item=>[String(item._id),String(workId(item))]))
    for (const source of page) {
        const key = source.sourceKey, trackingId = String(source.trackingId), batchId = String(source.reviewBatchId)
        const record = byKey.get(batchId+'|'+key), outcome = record?.outcome
        const change = changes.get(trackingId)
        if (!change || outcome?.state!=='review' || outcome.trackingId!==trackingId ||
            outcome.mediaId!==byTracking.get(trackingId) || outcome.mediaId!==change.value?.media?.id ||
            outcome.saved?.sourceKey!==key || outcome.saved.mediaRevision!==change.value.media.revision) {
            // A stale receipt must not hide the other choices on the same page.
            unavailable++
            continue
        }
        if (!outcome.choicesComplete || outcome.choices?.length<2) continue
        const connectorChoices = candidates.flatMap(candidate=>candidate.sourceKey===key &&
            String(candidate.batchId)===batchId && candidate.selection?.item?.identity ?
            [{choiceId:candidate.choiceId,identity:candidate.selection.item.identity}] : [])
        const {title,medium,creators,aliases,progress,source:original} = record.capture
        const {mediaId,choices,reason,candidateCount,evidenceRevision,choicesComplete} = outcome
        rows.push({batchId,connectorChoices,capture:{sourceKey:key,title,medium,creators,aliases,
            progress:{resumeChapter:progress?.resumeChapter},source:{resumeUrl:original.resumeUrl,series:original.series}},
            outcome:{state:'review',mediaId,trackingId,choices,reason,candidateCount,evidenceRevision,choicesComplete,
                saved:{mediaRevision:outcome.saved.mediaRevision,trackingRevision:change.sequence,sourceKey:key,
                    workState:change.value.media.workState}}})
    }
    return {ownerId:owner,rows,...(unavailable && {unavailable}),next:matches.length>pageSize?page.at(-1).sourceKey:null}
}

module.exports = {browserReadingPage,browserDecisions}
