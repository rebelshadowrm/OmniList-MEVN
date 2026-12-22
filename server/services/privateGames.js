// Website changes to a private card. No catalog edits, device grants, tracking
// mutations or file access. Each group commits under one owner/revision fence.
const {isDeepStrictEqual}=require('node:util')
const {Observation}=require('../models/discovery')
const Source=require('../models/entitySource')
const {Account,Receipt}=require('../models/companion')
const {transaction}=require('./companion')
const {ApiError,invalid,shape,array,choice,revision}=require('../utils/companionInput')
const {hash}=require('../utils/discoveryInput')
const input=require('../utils/privateLibraryInput')
const {readCards,project,providerDetails,mergeDetails,storeCard}=require('./privateGameCards')
const {budgeted}=require('../providers/budget')
const {createF95Provider}=require('../providers/f95')

const changed=()=>new ApiError(409,'changed_game','Reload the games before applying changes. No rows were overwritten.')
const keyFor=id=>'F95:'+id
const byKey=(owner,ids,session)=>Observation.find({user:owner,key:{$in:ids.map(keyFor)}})
    .select('+card').sort('_id').session(session).lean()

function parse(body){
    const {action,confirmed,rows}=shape(body,['action','confirmed','rows'],'private game changes')
    if(confirmed!==true)invalid('explicit confirmation')
    const extra={save:['edits','links'],edit:['edits','links'],remove:[],restore:[],queue:[],unqueue:[],review:['decision'],inventory:['inventory']}
    choice(action,Object.keys(extra),'private action')
    const changes=array(rows,50,value=>{
        const row=shape(value,['externalId','baseRevision',...extra[action]],'private change')
        const externalId=input.externalId(row.externalId)
        const out={externalId,baseRevision:revision(row.baseRevision)}
        if(action==='review')out.decision=choice(row.decision,['accepted','deferred','open'],'review decision')
        if(action==='inventory'){
            const {capturedAt,...record}=shape(row.inventory,['capturedAt','source','desktop','catalog'],'evidence')
            out.inventory={...input.inventoryRecord(record),capturedAt:input.checkedDate(capturedAt)}
            if(out.inventory.source.externalId!==externalId||Date.parse(capturedAt)>Date.now()+300000)invalid('evidence identity or time')
        }
        if(row.edits!==undefined)out.edits=input.metadata(row.edits)
        if(row.links!==undefined)out.links=input.details({links:row.links},externalId).links
        if(action==='edit'&&!out.edits&&!out.links?.length)invalid('empty game edit')
        return out
    },'selected games')
    if(!changes.length||changes.length!==new Set(changes.map(row=>row.externalId)).size)invalid('distinct games')
    return {action,changes}
}

async function manage(owner,key,body){
    const {action,changes}=parse(body)
    const digest=hash({mode:'personal-games',action,changes})
    const ids=changes.map(row=>row.externalId)
    return transaction(owner,async ({session})=>{
        const prior=await Receipt.findOne({owner,key}).session(session).lean()
        if(prior){
            if(prior.digest!==digest)throw new ApiError(409,'idempotency_conflict','This key belongs to another request.')
            return prior.response
        }
        const existing=await byKey(owner,ids,session)
        const verified=await Source.find({source:'F95',externalId:{$in:ids},lastSuccessAt:{$ne:null},
            'metadata.title':{$type:'string',$ne:''}}).select('entityId externalId lastSuccessAt metadata').session(session).lean()
        for(const change of changes){
            const {externalId:id,baseRevision}=change
            const row=existing.find(r=>r.key===keyFor(id))
            if((row?.revision??0)!==baseRevision||row&&(row.threadId!==id||row.kind!=='discovered'))throw changed()
            const source=verified.find(s=>s.externalId===id)
            let pending
            if(!row&&!['inventory','save'].includes(action)&&!source){
                const page=await readCards(owner,session,{thread:id})
                pending=page.rows.find(r=>r.externalId===id&&r.privateTracking)
                if(!pending||!['edit','review'].includes(action))throw changed()
            }
            const card={...row?.card}
            const snapshot=providerDetails(source)
            if(snapshot.title)card.capture=mergeDetails(card.capture,snapshot)
            if(change.links?.length)card.capture=mergeDetails(card.capture,{links:change.links})
            if(change.edits)card.edits={...card.edits,...change.edits}
            if(action==='review')card.review=change.decision
            if(action==='queue'){
                if(row?.state==='ignored')throw changed()
                card.queued=true
            }
            if(action==='unqueue'||action==='remove')delete card.queued
            if(action==='inventory'){
                const prev=card.inventory
                if(prev&&(prev.capturedAt>change.inventory.capturedAt||
                    prev.capturedAt===change.inventory.capturedAt&&!isDeepStrictEqual(prev,change.inventory)))throw changed()
                card.inventory=change.inventory
            }
            let state=row?.state??'discovered'
            if(action==='remove')state='ignored'
            if(action==='restore'||action==='save')state='watchlist'
            if(!row){
                const title=change.edits?.title??snapshot.title??pending?.title??'F95 '+id
                await Observation.create([{user:owner,key:keyFor(id),title,threadId:id,kind:'discovered',state,provider:'F95',
                    providerId:id,revision:1,card,...(source&&{entityId:source.entityId,decision:'source'})}],{session})
            }else if(state!==row.state||!isDeepStrictEqual(row.card??{},card)){
                const out=await Observation.updateOne({_id:row._id,user:owner,revision:baseRevision},
                    {$set:{card,state},$inc:{revision:1}},{session,runValidators:true})
                if(out.matchedCount!==1)throw changed()
            }
        }
        const response={ownerId:owner,rows:await project(owner,await byKey(owner,ids,session),session)}
        await Receipt.create([{owner,key,digest,response}],{session})
        return response
    })
}

// No fetch inside a retryable transaction. The provider budget is shared with
// existing refresh jobs. A repeated lookup uses the stored capture.
const lookups=new Map()
const complete=d=>Boolean(d.title&&d.description&&d.developer&&d.tags?.length&&d.version)
function lookup(id){
    if(!lookups.has(id)){
        const operation=async()=>{
            let provider
            try{provider=createF95Provider()}catch{
                throw new ApiError(503,'provider_disabled','F95 lookup is off. You can keep or edit this private page.')
            }
            try{
                const {metadata,upstreamCachedAt}=await budgeted('F95',()=>provider.getThread(id))
                if(metadata.threadId!==id)throw Error('identity mismatch')
                const details=providerDetails({metadata,lastSuccessAt:new Date()})
                if(!details.title)throw Error('invalid title')
                const age=Date.now()-Date.parse(upstreamCachedAt)
                const stale=Boolean(upstreamCachedAt)&&(age<0||age>=7*86400000)
                const checkedAt=age>=0?upstreamCachedAt:details.capturedAt
                return {details,stale,checkedAt}
            }catch(error){
                if(error.code==='rate_limited')throw new ApiError(429,'rate_limited','The source is cooling down. Resume after the wait.',
                    {retryAfter:Math.min(86400,Math.max(1,error.retryAfter??60))})
                throw new ApiError(503,'provider_unavailable','The source is unavailable. Your saved page is unchanged.')
            }
        }
        lookups.set(id,operation().finally(()=>lookups.delete(id)))
    }
    return lookups.get(id)
}
async function enrich(owner,body){
    const {externalId,confirmed,baseRevision,checkRelease=false}=shape(body,['externalId','confirmed','baseRevision','checkRelease'],'detail lookup')
    const id=input.externalId(externalId)
    revision(baseRevision)
    if(typeof checkRelease!=='boolean')invalid('release check')
    if(confirmed!==true)invalid('explicit lookup confirmation')
    const current=async session=>{
        const [doc]=await byKey(owner,[id],session)
        if(!doc||doc.threadId!==id||doc.state==='ignored'||doc.kind!=='discovered')throw changed()
        return doc
    }
    const first=await transaction(owner,async({session})=>{
        const record=await current(session)
        const [row]=await project(owner,[record],session)
        if(record.revision!==baseRevision||row.conflict||checkRelease&&!row.installedVersion)throw changed()
        const recent=Date.now()-Date.parse(record.card?.checkedAt)<86400000
        const reuse=checkRelease?row.hasUpdate===true||row.freshness==='fresh'&&Date.now()-Date.parse(row.checkedAt)<86400000:
            complete(row.details)
        if(reuse||recent){
            if(record.card?.queued){
                const card={...record.card}
                delete card.queued
                await storeCard(owner,session,record,card)
                const [updated]=await project(owner,[await current(session)],session)
                return {ownerId:owner,row:updated,source:'stored'}
            }
            return {ownerId:owner,row,source:'stored'}
        }
    })
    if(first)return first
    const {details,stale,checkedAt}=await lookup(id)
    return transaction(owner,async({session})=>{
        const record=await current(session)
        if(record.revision!==baseRevision||(await project(owner,[record],session))[0].conflict)throw changed()
        const card={...record.card,checkedAt:details.capturedAt,capture:mergeDetails(record.card?.capture,details)}
        if(details.version&&(!card.release||Date.parse(checkedAt)>=Date.parse(card.release.checkedAt))){
            card.release={latestVersion:details.version,checkedAt,stale}
        }
        delete card.queued
        await storeCard(owner,session,record,card)
        const [row]=await project(owner,[await current(session)],session)
        return {ownerId:owner,row,source:'provider'}
    })
}

async function filters(owner,session=null){
    const account=await Account.findById(owner).select('+gameFilters +gameFilterRevision').session(session).lean()
    return {ownerId:owner,filters:account?.gameFilters??[],revision:account?.gameFilterRevision??0}
}
async function changeFilters(owner,value){
    const {baseRevision,action,filter}=shape(value,['action','filter','baseRevision'],'filter change')
    const entry=input.gameFilter(filter)
    choice(action,['save','remove'],'filter change')
    revision(baseRevision)
    return transaction(owner,async ({session})=>{
        const current=await filters(owner,session)
        if(current.revision!==baseRevision)throw new ApiError(409,'changed_filters','Reload saved filters before making changes.')
        const next=current.filters.filter(f=>f.name!==entry.name)
        if(action==='save')next.push(entry)
        if(next.length>30)invalid('maximum 30 saved filters')
        await Account.updateOne({_id:owner},{$set:{gameFilters:next},$inc:{gameFilterRevision:1}},{session})
        return {ownerId:owner,filters:next,revision:baseRevision+1}
    })
}
module.exports={manage,enrich,filters,changeFilters}
