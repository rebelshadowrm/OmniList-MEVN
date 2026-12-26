const {isDeepStrictEqual}=require('node:util')
const {Types:{ObjectId}}=require('mongoose')
const {Observation}=require('../models/discovery')
const Source=require('../models/entitySource')
const Item=require('../models/mediaListItem')
const {GameHistory,GameSourceClaim,Reference}=require('../models/companion')
const {invalid,ApiError}=require('../utils/companionInput')
const {sourceIdentity}=require('../utils/gameInput')
const {versionState}=require('../utils/discoveryStatus')
const input=require('../utils/privateLibraryInput')

const dedupe=(values,limit)=>[...new Set(values.filter(Boolean))].slice(0,limit)
const iso=v=>v?new Date(v).toISOString():undefined
function safe(value,field,max) {
    if(typeof value!=='string')return
    try{return input.text(value.replace(/\s+/g,' ').trim().slice(0,max),field,max)}catch{return undefined}
}
// Public provider credits and genre lists often use "A/B/C". Preserve the
// catalog text and adapt only the compact card, which rejects path-like text.
function cardText(value,field,max) {
    const exact=safe(value,field,max)
    if (exact||typeof value!=='string') return exact
    const prose=value.split(/\b(?:secret|token|password|cookie|authorization|signature|session|api[_-]?key)\s*[:=]|\bBearer\s+/i,1)[0]
        .replace(/(^|\s)([\p{L}\d_-]+(?:\/[\p{L}\d_-]+){2,})\/?(?=[.,;:!?]|\s|$)/gu,
            (_,space,list)=>space+list.split('/').join(', '))
    return safe(prose,field,max)
}
function providerDetails(source) {
    if(!source?.metadata?.title||!source.lastSuccessAt&&source.error?.code!=='not_found')return {}
    const m=source.metadata
    return Object.fromEntries(Object.entries({title:safe(m.title,'title',240),version:safe(m.currentVersion,'version',80),
        description:cardText(m.description,'description',3000),developer:cardText(m.developer,'developer',160),
        tags:dedupe((Array.isArray(m.tags)?m.tags:[]).map(v=>safe(v,'tag',64)),32),
        aliases:dedupe([...(source.previousTitles??[]),...(Array.isArray(m.aliases)?m.aliases:[])].map(v=>safe(v,'alias',240)),40),
        capturedAt:iso(source.lastSuccessAt)}).filter(([,v])=>v!=null&&(!Array.isArray(v)||v.length)))
}
// Captures only add evidence. Never let an empty refresh erase good fields, or
// replace an owner edit with a provider's preferred spelling.
function mergeDetails(previous={},next={}) {
    const newer=!previous.capturedAt||!!next.capturedAt&&next.capturedAt>=previous.capturedAt
    const out=newer?{...previous,...next}:{...next,...previous}
    const links=[...new Set([...(previous.links??[]),...(next.links??[])])]
    if(links.length>50)invalid('more than 50 saved return links for one game')
    if(links.length)out.links=links
    for (const [name,limit] of [['tags',32],['aliases',40]]) {
        const values=dedupe([...(previous[name]??[]),...(next[name]??[])],limit)
        if(values.length)out[name]=values
        else delete out[name]
    }
    return out
}
const fields='title threadId entityId state decision rejectedEntities revision createdAt installation personal +card'
async function readCards(owner,session,{after,thread,limit=50}={}) {
    const filter={user:owner,provider:'F95',kind:'discovered',threadId:thread??{$exists:true}}
    const rows=await Observation.find({...filter,...(after&&{_id:{$gt:after}})}).select(fields)
        .sort('_id').limit(limit+1).session(session).lean()
    // Standalone game cards are ordered together with browser captures. Resolve
    // the owner and source in MongoDB, without downloading the entire game list
    // for each page. A captured thread always wins, even on an earlier page.
    const known=new Set(await Observation.distinct('threadId',filter).session(session))
    if(!thread||!known.has(thread)){
        const related=await Item.aggregate([
            {$match:{user:new ObjectId(String(owner)),mediaType:'GAME',catalogEntityId:{$type:'objectId'}}},
            {$lookup:{from:Source.collection.name,localField:'catalogEntityId',foreignField:'entityId',as:'link'}},
            {$unwind:'$link'},
            {$match:{'link.source':'F95',
                ...(thread&&{'link.externalId':thread})}},
            {$project:{_id:'$link._id',externalId:'$link.externalId',entityId:'$link.entityId',title:1}},
        ]).session(session)
        const add=(ref,item,verified=false)=>{
            if(!item||known.has(ref.externalId)||!/^[1-9]\d{0,14}$/.test(ref.externalId))return
            // Choose the best evidence before filtering by cursor. An earlier
            // verified card must not reappear later as a private claim.
            known.add(ref.externalId)
            if(after&&String(ref._id)<=after)return
            rows.push({_id:ref._id,title:item.title,threadId:ref.externalId,state:'discovered',
                ...(verified&&{entityId:ref.entityId,decision:'source'}),trackedOnly:true,revision:0})
        }
        for(const source of related)add(source,source,true)
        // A private placeholder can own a rating and play history. Only its
        // owner's live games may supply these cards, which remain unverified.
        const scope={owner,provider:'F95',...(thread&&{externalId:thread})}
        const claims=(await GameSourceClaim.find(scope).select('externalId trackingId').sort('_id')
            .session(session).lean()).filter(row=>!known.has(row.externalId))
        const refs=(await Reference.find(scope).select('externalId mediaId').sort('_id')
            .session(session).lean()).filter(row=>!known.has(row.externalId))
        if(claims.length||refs.length){
            const tracked=await Item.find({user:owner,mediaType:'GAME',$or:[
                {_id:{$in:claims.map(c=>c.trackingId)}},{mediaIdentityId:{$in:refs.map(r=>r.mediaId)}}]})
                .select('title +mediaIdentityId').session(session).lean()
            const byId=new Map(tracked.map(item=>[String(item._id),item]))
            for(const claim of claims)add(claim,byId.get(String(claim.trackingId)))
            const byWork=new Map(tracked.map(item=>[String(item.mediaIdentityId),item]))
            for(const ref of refs)add(ref,byWork.get(String(ref.mediaId)))
        }
        rows.sort((a,b)=>String(a._id).localeCompare(String(b._id)))
    }
    const cards=await project(owner,rows.slice(0,limit),session)
    // Leave room for the envelope and escaping under Desktop's 2 MiB cap.
    // A byte-limited short page still has a cursor, even if this was the
    // last database batch. Resume after the last card actually returned.
    let bytes=0,count=0
    for(const card of cards){
        const size=Buffer.byteLength(JSON.stringify(card))+1
        if(count&&bytes+size>1536*1024)break
        bytes+=size
        count++
    }
    return {ownerId:String(owner),rows:cards.slice(0,count),next:rows.length>count?cards[count-1].id:null}
}
function releases(record,source,item) {
    const inventory=record.card?.inventory
    const local=inventory?.desktop
    const copies=local?.copies??[]
    const reported=local?.installed
    const installation=reported===true?'installed':reported===false?'not_installed':
        record.installation??(item?.installedVersion?.value?'installed':'unknown')
    const installed=installation==='installed'?(local?local.version:item?.installedVersion?.value):undefined
    // A browser title or manual label is useful context, never a release
    // check. Keep the last successful check separate from those captures.
    const now=Date.now()
    const verifiedVersion=safe(source?.metadata?.currentVersion,'version',80)
    const latest=[source?.lastSuccessAt&&verifiedVersion&&{
        latestVersion:verifiedVersion,checkedAt:iso(source.lastSuccessAt),
        stale:Boolean(source.error?.code)||!(+new Date(source.freshUntil)>now),
    },record.card?.release,inventory?.catalog].filter(v=>v?.latestVersion)
        .sort((a,b)=>Date.parse(b.checkedAt)-Date.parse(a.checkedAt))[0]
    const latestVersion=latest?.latestVersion??record.card?.capture?.version
    const checkedAt=latest?.checkedAt
    const age=now-Date.parse(checkedAt)
    const fresh=latest?.stale===false&&age>=0&&age<7*86400000
    const incompatible=(local?.channel??'')!==(latest?.channel??'')||
        !local?.version&&(item?.installedVersion?.platform||item?.installedVersion?.channel||
            (item?.installedVersion?.sourceRecordId&&String(item.installedVersion.sourceRecordId)!==String(source?._id)))
    const comparison=fresh&&!incompatible?versionState(installed,latestVersion):'unknown'
    return {installation,...(installed&&{installedVersion:installed}),...(latestVersion&&{latestVersion}),
        ...(checkedAt&&{checkedAt}),freshness:!checkedAt?'unknown':fresh?'fresh':'stale',
        hasUpdate:comparison==='newer'?true:['same','older'].includes(comparison)?false:null,
        ...(copies.length&&{copies}),...(local?.saveOnly&&{saveOnly:true})}
}
async function project(owner,records,session){
    if(!records.length)return []
    const threads=records.map(row=>row.threadId)
    const sources=await Source.find({source:'F95',externalId:{$in:threads}})
        .select('externalId entityId previousTitles lastSuccessAt freshUntil error.code metadata.title metadata.currentVersion '+
            'metadata.description metadata.developer metadata.tags metadata.aliases').session(session).lean()
    const byThread=new Map(sources.map(row=>[row.externalId,row]))
    const claims=await GameSourceClaim.find({owner,provider:'F95',externalId:{$in:threads}})
        .select('externalId trackingId').session(session).lean()
    const privateRefs=await Reference.find({owner,provider:'F95',externalId:{$in:threads}})
        .select('externalId mediaId').session(session).lean()
    const tracking=await Item.find({user:owner,mediaType:'GAME',$or:[
        {catalogEntityId:{$in:sources.map(s=>s.entityId)}},
        {mediaIdentityId:{$in:privateRefs.map(r=>r.mediaId)}},{_id:{$in:claims.map(c=>c.trackingId)}},
    ]}).select('catalogEntityId title status progress rating +mediaIdentityId +installedVersion +playedVersion +personalTags +companion').session(session).lean()
    const byGame=new Map(tracking.map(item=>[String(item.catalogEntityId),item]))
    const byId=new Map(tracking.map(item=>[String(item._id),item]))
    const byWork=new Map(tracking.map(item=>[String(item.mediaIdentityId),item]))
    const plays=tracking.length?await GameHistory.aggregate([
        {$match:{owner:new ObjectId(String(owner)),trackingId:{$in:tracking.map(t=>t._id)},'event.kind':'played'}},
        {$sort:{'event.occurredAt':-1,_id:-1}},{$group:{_id:'$trackingId',event:{$first:'$event'}}},
    ]).session(session):[]
    const last=new Map(plays.map(p=>[String(p._id),p.event]))
    return records.map(record=>{
        const externalId=record.threadId,source=byThread.get(externalId)
        const mediaId=source?String(source.entityId):null
        const linked=byGame.get(mediaId)
        // A private identity restored into a different catalog may carry history.
        // Only display unambiguous owner evidence. It can never certify closure.
        const personal=new Set([
            ...claims.filter(c=>c.externalId===externalId).map(c=>byId.get(String(c.trackingId))),
            ...privateRefs.filter(r=>r.externalId===externalId).map(r=>byWork.get(String(r.mediaId))),
        ])
        const conflict=record.decision==='rejected'||Boolean(record.entityId&&String(record.entityId)!==mediaId)||
            record.rejectedEntities?.includes(mediaId)===true||
            Boolean(personal.size&&(!linked||personal.size!==1||!personal.has(linked)))
        const verified=Boolean(!conflict&&source?.lastSuccessAt&&source.metadata?.title)
        const privateItem=!source&&!record.entityId&&record.decision!=='rejected'&&personal.size===1?[...personal][0]:null
        const item=!conflict&&linked?linked:privateItem
        const provider=!conflict&&source?.metadata?.title?providerDetails(source):{}
        const captured=mergeDetails(record.card?.capture,provider)
        // A later browser visit often only has a URL slug. Prefer the catalog
        // name and retain the saved spelling for search. Owner edits still win.
        const aliases=[...(record.personal?.aliases??[]),record.card?.capture?.title,record.title]
            .filter(v=>v&&v!==(provider.title??captured.title)).map(v=>safe(v,'alias',240))
        const details={links:[],...captured,...(provider.title&&{title:provider.title}),aliases:dedupe([...(captured.aliases??[]),...aliases],40),
            tags:dedupe([...(captured.tags??[]),...(item?.personalTags??[]).map(v=>safe(v,'tag',64))],32),
            ...record.card?.edits}
        const savedLinks=(item??linked)?.companion?.gameLinks?.[externalId]??[]
        if (savedLinks.length) details.links=[...new Set([...details.links,...savedLinks])]
        details.title=details.title||safe(item?.title,'title',240)||safe(record.title,'title',240)||'F95 '+externalId
        details.capturedAt??=iso(record.createdAt)
        const played=last.get(String(item?._id))
        const release=releases(record,verified?source:null,item)
        if(conflict)release.hasUpdate=null
        return {id:String(record._id),provider:'F95',externalId,title:details.title,details,
            state:record.state,revision:record.revision??0,conflict,verified,
            trackingId:!conflict&&linked?String(linked._id):null,mediaId:!conflict&&(verified||linked)?mediaId:null,
            ...(privateItem&&{privateTracking:true}),
            returnUrl:sourceIdentity('F95',externalId).url,review:record.card?.review??'open',
            queued:record.card?.queued===true,trackedOnly:Boolean(record.trackedOnly),...release,
            ...(item&&{tracking:{status:item.status,...(Number.isFinite(item.rating)&&item.rating>=0&&{rating:item.rating}),
                ...(Number.isFinite(item.progress)&&item.progress>=0&&{progress:item.progress}),installedVersion:item.installedVersion?.value,
                lastPlayedVersion:played?.version?.value??item.playedVersion?.value,lastPlayedAt:played?.occurredAt}})}
    })
}
async function storeCard(owner,session,record,card){
    if(isDeepStrictEqual(record.card??{},card))return
    const out=await Observation.updateOne({_id:record._id,user:owner,revision:record.revision??0},
        {$set:{card},$inc:{revision:1}},{session})
    if(out.matchedCount!==1)throw new ApiError(409,'changed_game','Reload this record before applying your changes.')
}
module.exports={readCards,releases,mergeDetails,providerDetails,project,storeCard}
