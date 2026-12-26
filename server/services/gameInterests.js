// Compatibility reads for old capture clients. Browser enrollment uses the same
// canonical import as Desktop. Never publish captured URLs or tab text.
const {Observation} = require('../models/discovery')
const {readCards,mergeDetails,providerDetails,project,storeCard}=require('./privateGameCards')
const Source = require('../models/entitySource')
const {Receipt} = require('../models/companion')
const {transaction,fenceReadingDevice} = require('./companion')
const {parseDiscovery,hash} = require('../utils/discoveryInput')
const {requestedDetails,externalId} = require('../utils/privateLibraryInput')
const {ApiError,invalid} = require('../utils/companionInput')

function parseInterest(content) {
    if (content?.format !== 'omnilist.game-discovery' || !Array.isArray(content.records) ||
        content.records.length > 100) invalid('game discovery')
    let parsed
    try { parsed = parseDiscovery(content) } catch { invalid('game discovery') }
    if (!parsed.length || parsed.length > 100 || parsed.some(row => row.error || row.identity?.source !== 'F95')) {
        invalid('F95 discovery records')
    }
    return parsed
}

async function listInterests(owner,after,thread,limit) {
    if(limit!==undefined&&!['50','250'].includes(limit))invalid('interest page size')
    if(thread!==undefined) {
        if(limit!==undefined)invalid('thread with page size')
        if(after!==undefined) invalid('thread with interest cursor')
        thread=externalId(thread)
    }
    // Snapshot reads keep the page consistent and leave the account
    // available for sync and edits during a long inventory refresh.
    let page
    await Observation.db.transaction(async session => {
        page = await readCards(owner,session,{after,thread,limit:limit==='250'?250:50})
    },{readConcern:{level:'snapshot'}})
    // Echo the scope even when a standalone card disappeared after undo.
    // A single-card result must never be mistaken for a complete snapshot.
    return thread===undefined ? page : {...page,thread}
}

async function saveInterests(owner,device,key,content,details,archiveById=true) {
    const parsed = parseInterest(content)
    const extra=requestedDetails(details,new Set(parsed.map(p=>p.identity.externalId)))
    if (archiveById) {
        // 1.0.17 and 1.0.18 send automatic captures here. They need a
        // legacy-shaped receipt, but no second discovery/watchlist record.
        const {enrollmentRow}=require('../utils/gameEnrollmentInput')
        const {importCanonicalGames}=require('./companion')
        const unique=[...new Map(parsed.map(p=>[p.identity.externalId,p])).values()]
        const rows=unique.map(({identity:{externalId:id}})=>enrollmentRow({baseRevision:0,
            media:{kind:'GAME',title:'F95 thread '+id,allowPublicPlaceholder:true,
                externalRefs:[{domain:'GAME',provider:'F95',externalId:id}]},
            patch:{status:'planning',visibility:'public'},returnLinks:extra.get(id)?.links}))
        await importCanonicalGames(owner,key,{rows,existing:'skip'},device)
        return transaction(owner,async({session})=>{
            await fenceReadingDevice(owner,device,session)
            const records=await Source.find({source:'F95',externalId:{$in:parsed.map(p=>p.identity.externalId)}})
                .select('externalId entityId').session(session).lean()
            const byThread=new Map(records.map(r=>[r.externalId,r]))
            const saved=await project(owner,unique.map(({identity:{externalId:id}})=>{
                const source=byThread.get(id)
                return {_id:source?._id,threadId:id,entityId:source?.entityId,trackedOnly:true,state:'discovered'}
            }),session)
            return {ownerId:String(owner),rows:saved}
        })
    }
    const digest = hash({mode:'save-game-interests',parsed,...(extra.size&&{details:[...extra]})})
    return transaction(owner,async ({session}) => {
        await fenceReadingDevice(owner,device,session)
        const prior = await Receipt.findOne({owner,key}).session(session).lean()
        if (prior) {
            if (prior.digest !== digest) throw new ApiError(409,'idempotency_conflict','This key was used for another request.')
            return prior.response
        }
        const keys = [...new Set(parsed.map(row => row.key))]
        const sources = await Source.find({source:'F95',externalId:{$in:parsed.map(row => row.identity.externalId)},
            lastSuccessAt:{$ne:null},'metadata.title':{$type:'string',$ne:''}}).select('entityId externalId metadata lastSuccessAt').session(session).lean()
        const known = new Map(sources.map(row => [row.externalId,row]))
        for (const row of parsed) {
            const threadId = row.identity.externalId
            const entityId = known.get(threadId)?.entityId
            const filter = {user:owner,key:row.key}
            const initial = {origin:'browser',provider:'F95',providerId:threadId,threadId,title:row.title,
                kind:'discovered',state:'watchlist',decision:entityId ? 'source' : 'unresolved',
                ...(entityId && {entityId}),personal:row.evidence.record}
            await Observation.updateOne(filter,{$setOnInsert:initial},{upsert:true,session,runValidators:true})
            await Observation.updateOne({...filter,'provenance.digest':{$ne:row.evidence.digest}},
                {$push:{provenance:{...row.evidence,importedAt:new Date()}}},{session})
        }
        // An earlier explicit ignore, rejection or installation survives another import.
        await Observation.updateMany({user:owner,key:{$in:keys},state:'discovered',decision:{$ne:'rejected'}},
            {$set:{state:'watchlist'},$inc:{revision:1}},{session})
        const query=()=>Observation.find({user:owner,key:{$in:keys}}).select('+card').sort('_id').session(session).lean()
        let records=await query()
        for(const record of records){
            const supplied=extra.get(record.threadId)
            const snapshot=providerDetails(known.get(record.threadId))
            if(!supplied&&!snapshot.title)continue
            const card=record.card??{}
            const capture=mergeDetails(mergeDetails(card.capture,snapshot),supplied)
            await storeCard(owner,session,record,{...card,capture})
        }
        if(extra.size||known.size)records=await query()
        const response = {ownerId:String(owner),rows:await project(owner,records,session)}
        await Receipt.create([{owner,key,digest,response}],{session})
        return response
    })
}

module.exports = {listInterests,saveInterests}
