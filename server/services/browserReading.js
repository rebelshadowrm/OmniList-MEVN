const {Types} = require('mongoose')
const Item = require('../models/mediaListItem')
const Entity = require('../models/catalogEntity')
const User = require('../models/user/user')
const {ReadingRecovery,ReadingObservation,Change,Reference} = require('../models/companion')
const {Page} = require('../models/pageArchive')
const Batch = require('../models/readingBatch')
const {ApiError,readingKinds,shape,id,invalid} = require('../utils/companionInput')
const {comics,titleKey} = require('../utils/readingTitle')
const {catalogRef} = require('../utils/entityRef')
const {chapterNumber} = require('../utils/readingPosition')
const {catalogUrl,positionMatches,landingFor,sourceForWork} = require('../utils/readerLocation')
const {exactResume} = require('./readingPlaces')
const {transaction,fenceReadingDevice} = require('./companion')

const pageSize = 50
const workId = item => item.catalogEntityId ?? item.mediaIdentityId
const currentStatus = status => ({current:'reading',watching:'reading',paused:'on-hold',planned:'planning',
    'plan to read':'planning','plan-to-read':'planning',finished:'completed'}[status]??status)
const positive = n => Number.isSafeInteger(n)&&n>0
const isComic = work => comics.includes(work.kind) &&
    !['novel','light novel','web novel'].includes(titleKey(work.format??work.publication?.format??work.snapshot?.format))

// Read the account page before joining its optional recovery rows. Account-sized
// lists never trigger provider lookups or an HTTP request per tracking record.
function sourceView(row, item, identified, account) {
    const {sourceKey,capture,sourceRevision=0,resolution,reviewBatchId} = row
    if (!sourceForWork(row,workId(item))) return
    const chapter = capture.resumeChapter ?? capture.progress?.resumeChapter ?? null
    const selected = item.companion?.resumeSourceKey === sourceKey
    const positions=[...(capture.observations ?? []).flatMap(({url,alternateUrl,displayChapter,chapter,episodeId}) =>
        [url,alternateUrl].filter(Boolean).map(url=>({url,chapter:displayChapter ?? (episodeId ? null : chapter) ?? null}))),
    ...(row.recent??[])]
    return {sourceKey,sourceRevision,resolution:resolution ?? (identified?'identified':'unknown'),
        selected,title:capture.title,url:capture.resumeUrl,chapter,observedAt:capture.progress?.observedAt,
        ...(account && {series:capture.series,pattern:capture.pattern,origin:capture.origin,seriesUrl:landingFor(capture)}),
        ...(resolution==='ambiguous' && reviewBatchId && {batchId:String(reviewBatchId)}),
        positions:positions.filter(p=>!catalogUrl(p.url) && (!account || positionMatches(p.url,p.chapter,capture)))}
}

function readingFacts(item,work,archive,sources,starred) {
    const details=work?.publication?.editionDetails
    const read = chapterNumber(item.companion?.completedChapter)
    const progress = item.progressUnit==='chapters' && Number.isSafeInteger(item.progress) && item.progress>=0 ? item.progress : null
    // A chapter URL may be the next unread chapter. Never use it to infer completion.
    const chaptersRead = Number.isSafeInteger(read) ? read : progress
    const totals = new Set([details?.chapterCountBasis==='publisher-series-total' && details.chapterCount,
        archive?.chapters,work?.snapshot?.chapters,
        item.progressUnit==='chapters' && item.progressTotal].filter(positive))
    const [total]=totals
    const chapterCount = totals.size===1 && (chaptersRead==null || total>=chaptersRead) ? total : null
    const published=[archive?.status,work?.publication?.status,work?.snapshot?.status]
        .map(titleKey).find(s=>s && s!=='unknown')
    const last = [item.companion?.lastReadAt,...sources
        .filter(s=>s.resolution==='identified' && positionMatches(s.url,s.chapter,s)).map(s=>s.observedAt)]
        .map(date=>Date.parse(date)).filter(t=>t>0 && t<=Date.now()+60000).sort((a,b)=>b-a)[0]
    return {status:currentStatus(item.status),favorite:item.companion?.favorite??starred,
        format:archive?.format||work?.publication?.format||work?.snapshot?.format||item.format||work?.kind||item.mediaType,
        chaptersRead,chapterCount,publishedComplete:['finished','completed','finished publishing'].includes(published),
        lastReadAt:last?new Date(last).toISOString():null}
}

async function browserReadingPage(owner, after, account=false) {
    const user = new Types.ObjectId(owner)
    const kinds = account?comics:readingKinds
    const items = await Item.aggregate([
        {$match:{user,mediaType:{$in:kinds},...(after && {_id:{$gt:new Types.ObjectId(after)}})}},
        {$sort:{_id:1}},
        ...(account?[{$limit:pageSize+1}]:[]),
        {$project:{catalogEntityId:1,mediaIdentityId:1,mediaType:1,status:1,title:1,entityRef:1,privateExactResume:1,
            format:1,progress:1,progressTotal:1,progressUnit:1,'companion.favorite':1,'companion.lastReadAt':1,
            'companion.resumeChapter':1,'companion.completedChapter':1,'companion.resumeSourceKey':1}},
        {$lookup:{from:ReadingRecovery.collection.name,let:{tracking:'$_id'},pipeline:[
            {$match:{owner:user,$expr:{$eq:['$trackingId','$$tracking']}}},
            {$lookup:{from:ReadingObservation.collection.name,let:{key:'$sourceKey'},pipeline:[
                {$match:{owner:user,$expr:{$eq:['$sourceKey','$$key']}}},{$sort:{_id:-1}},{$limit:10},
                {$project:{_id:0,url:'$resumeUrl',chapter:'$resumeChapter'}},
            ],as:'recent'}},
            {$project:{mediaId:1,sourceKey:1,sourceRevision:1,resolution:1,reviewBatchId:1,recent:1,'capture.title':1,'capture.resumeUrl':1,
                'capture.origin':1,'capture.series':1,'capture.seriesUrl':1,'capture.pattern':1,
                'capture.resumeChapter':1,'capture.progress':1,'capture.observations':1}},
        ],as:'sources'}},
        ...(!account?[{$match:{$or:[{'sources.0':{$exists:true}},{'privateExactResume.resume':{$exists:true}}]}},
            {$limit:pageSize+1}]:[]),
    ])
    const page = items.slice(0,pageSize),ids=page.map(workId).filter(Boolean)
    const [works,profile,archives,refs]=await Promise.all([
        Entity.find({_id:{$in:ids},kind:{$in:kinds},mergedInto:null,provisionalOwner:account?{$in:[null,user]}:null})
            .select('title overrides.title kind workState provisionalOwner publication.status publication.format publication.editionDetails.chapterCount publication.editionDetails.chapterCountBasis snapshot.format snapshot.status snapshot.chapters').lean(),
        account && User.findById(user).select('userProfile.favorites.mediaFavorites.media.entityRef').lean(),
        account ? Page.find({mediaId:{$in:ids},domain:{$in:comics},savedAt:{$ne:null}})
            .select('mediaId detail.chapters detail.status detail.format').lean() : [],
        account ? Reference.find({owner:null,mediaId:{$in:ids},provider:'ANILIST',domain:{$in:comics}})
            .select('mediaId externalId provider domain').lean() : [],
    ])
    const byId=new Map(works.map(work=>[String(work._id),work]))
    const stars=new Set((profile?.userProfile?.favorites?.mediaFavorites??[])
        .flatMap(row=>row.media?.entityRef?[catalogRef(row.media.entityRef)?.key]:[]).filter(Boolean))
    const rows=[]
    for (const item of page) {
        const trackingId=String(item._id)
        const work=byId.get(String(workId(item)))
        if (!account && !work || account && !isComic(work??{kind:item.mediaType,format:item.format})) continue
        const mediaId=work?String(work._id):null
        const identified=Boolean(work && !work.provisionalOwner && work.workState!=='details-under-review')
        const exact=exactResume(item)
        const sources=work?item.sources.map(row=>sourceView(row,item,identified,account)).filter(Boolean):[]
        if (work && exact.state==='exact') sources.push({sourceKey:'exact:'+trackingId,sourceRevision:exact.sourceRevision,
            resolution:'identified',url:exact.resume.url,chapter:exact.resume.chapter,
            ...(account && exact.resume.source),
            positions:exact.resume.alternateUrl && !catalogUrl(exact.resume.alternateUrl)?
                [{url:exact.resume.alternateUrl,chapter:exact.resume.chapter}]:[]})
        if (!account && !sources.length) continue
        const ids = new Set([item.entityRef,...refs.filter(ref=>String(ref.mediaId)===mediaId)]
            .filter(ref=>ref?.provider==='ANILIST' && comics.includes(ref.domain) &&
                /^[1-9]\d{0,9}$/.test(ref.externalId) && Number(ref.externalId)<=2147483647)
            .map(ref=>ref.externalId))
        const anilistId=ids.size===1?[...ids][0]:undefined
        const archive=archives.filter(p=>String(p.mediaId)===mediaId)
        const starred=Boolean(item.entityRef && stars.has(catalogRef(item.entityRef)?.key) ||
            anilistId && stars.has('ANILIST:MANGA:'+anilistId))
        rows.push({mediaId,trackingId,kind:work?.kind??item.mediaType,title:work?.overrides?.title||work?.title||item.title,
            status:item.status,resumeChapter:item.companion?.resumeChapter??null,selectedSourceKey:item.companion?.resumeSourceKey??null,
            identified,sources,...(anilistId && {anilistId}),
            ...(account && {...readingFacts(item,work,archive.length===1?archive[0].detail:null,sources,starred),
                path:anilistId ? '/manga/'+anilistId : work && !work.provisionalOwner ? '/manga/'+mediaId : '/library#tracking-'+trackingId})})
    }
    return {ownerId:String(owner),rows,next:items.length>pageSize?String(page.at(-1)._id):null,...(account&&{accountList:true})}
}

// Browser stars belong to the owner, without publishing private titles in the
// profile's public favorites. Until overridden, use the existing profile star.
async function setFavorite(owner,device,body) {
    const {trackingId,mediaId,favorite}=shape(body,['trackingId','mediaId','favorite'],'reading favorite')
    id(trackingId)
    id(mediaId)
    if (typeof favorite!=='boolean') invalid('favorite')
    return transaction(owner,async ({session})=>{
        await fenceReadingDevice(owner,device,session)
        const filter={_id:trackingId,user:owner,mediaType:{$in:comics},
            $or:[{catalogEntityId:mediaId},{catalogEntityId:null,mediaIdentityId:mediaId}]}
        const saved=await Item.findOneAndUpdate(filter,{$set:{'companion.favorite':favorite}},{session,new:true})
            .select('+companion').lean()
        if (!saved || saved.companion?.favorite!==favorite) throw new ApiError(409,'reading_changed','Reload the current reading entry.')
        return {ownerId:String(owner),mediaId,trackingId,favorite}
    })
}

// Conflicts need neither the entire shelf nor a separate transaction for every
// ambiguous title. The active recovery pointer supersedes earlier batch receipts.
async function browserDecisions(owner, after) {
    const matches = await ReadingRecovery.find({owner,resolution:'ambiguous',reviewBatchId:{$ne:null},
        ...(after && {sourceKey:{$gt:after}})}).sort('sourceKey').limit(pageSize+1)
        .select('sourceKey trackingId mediaId reviewBatchId capture.origin capture.resumeUrl').lean()
    // New ingestion conflicts live solely on their batch until a selection.
    const tickets=await Batch.aggregate([
        {$match:{owner:new Types.ObjectId(owner),'rows.outcome.ticket':true}},
        {$unwind:'$rows'},
        {$match:{'rows.outcome.ticket':true,...(after&&{'rows.capture.sourceKey':{$gt:after}})}},
        {$sort:{_id:1}},
        {$group:{_id:'$rows.capture.sourceKey',reviewBatchId:{$first:'$_id'}}},
        {$sort:{_id:1}},{$limit:pageSize+1}
    ])
    const combined=new Map(matches.map(row=>[row.sourceKey,row]))
    for (const ticket of tickets) if (!combined.has(ticket._id))
        combined.set(ticket._id,{sourceKey:ticket._id,reviewBatchId:ticket.reviewBatchId})
    const page = [...combined.values()].sort((a,b)=>a.sourceKey.localeCompare(b.sourceKey)).slice(0,pageSize)
    const rows = []
    let unavailable = 0
    if (!page.length) return {ownerId:owner,rows,next:null}
    const keys = page.map(row=>row.sourceKey), batches = page.map(row=>row.reviewBatchId)
    const ids = page.map(row=>row.trackingId).filter(Boolean)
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
    const optionIds = [...new Set(active.flatMap(batch=>batch.rows.flatMap(row=>
        row.outcome?.choices?.flatMap(option=>option.mediaId??[])??[])))]
    const tracked=optionIds.length ? await Item.find({user:owner,mediaType:{$in:comics},
        $or:[{catalogEntityId:{$in:optionIds}},{catalogEntityId:null,mediaIdentityId:{$in:optionIds}}]})
        .select('catalogEntityId +mediaIdentityId').lean() : []
    for (const source of page) {
        const key = source.sourceKey, trackingId = String(source.trackingId), batchId = String(source.reviewBatchId)
        const record = byKey.get(batchId+'|'+key), outcome = record?.outcome
        if (outcome?.ticket) {
            const connectorChoices=candidates.filter(candidate=>candidate.sourceKey===key && String(candidate.batchId)===batchId &&
                candidate.selection?.item?.identity).map(({choiceId,selection})=>({choiceId,identity:selection.item.identity}))
            rows.push({batchId,capture:record.capture,outcome,connectorChoices})
            continue
        }
        if (!record || catalogUrl(record.capture.source?.resumeUrl) || !sourceForWork(source,outcome?.mediaId)) continue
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
        const choicesWithPages=choices.map(choice=>{
            const identity=connectorChoices.find(item=>item.choiceId===choice.choiceId)?.identity
            const pageUrl=choice.mediaId?'/manga/'+choice.mediaId:identity?.publication?.references?.[0]?.url
            const existing=tracked.filter(item=>String(workId(item))===choice.mediaId && String(item._id)!==trackingId)
            return {...choice,...(pageUrl&&{pageUrl}),...(existing.length===1 && {existingTrackingId:String(existing[0]._id)})}
        })
        rows.push({batchId,connectorChoices,capture:{sourceKey:key,title,medium,creators,aliases,
            progress:{resumeChapter:progress?.resumeChapter},source:{resumeUrl:original.resumeUrl,series:original.series,
                seriesUrl:landingFor(original),chapterPattern:original.chapterPattern}},
            outcome:{state:'review',mediaId,trackingId,choices:choicesWithPages,reason,candidateCount,evidenceRevision,choicesComplete,
                saved:{mediaRevision:outcome.saved.mediaRevision,trackingRevision:change.sequence,sourceKey:key,
                    workState:change.value.media.workState}}})
    }
    return {ownerId:owner,rows,...(unavailable && {unavailable}),next:combined.size>pageSize?page.at(-1).sourceKey:null}
}

module.exports = {browserReadingPage,browserDecisions,setFavorite}
