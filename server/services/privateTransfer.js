// An addition to a populated library carries only selected private pages. No
// tracking, catalog ids, installation state, schedules or account grants travel.
const {isDeepStrictEqual}=require('node:util')
const {Receipt,PrivateReading}=require('../models/companion')
const {Observation}=require('../models/discovery')
const {ApiError,invalid}=require('../utils/companionInput')
const {hash}=require('../utils/discoveryInput')
const {text,details,metadata,readingLink}=require('../utils/privateLibraryInput')
const {pick}=require('../utils/libraryBackup')

function trackedThreads(library){
    const works=new Set(library.items.map(row=>row.workId))
    const refs=library.works.filter(w=>works.has(w.id)).flatMap(w=>w.externalRefs)
    return new Set([...refs,...library.claims.map(c=>c.ref)].filter(r=>r.provider==='F95').map(r=>r.externalId))
}
function privateGame(row){
    const id=row.threadId
    const capture=details(row.card?.capture??{},id)
    const edits=metadata(row.card?.edits??{})
    const title=text(edits.title??capture.title??row.title,'title',240)
    capture.title??=text(row.title,'title',240)
    const aliases=[...new Set([...(capture.aliases??[]),...(row.personal?.aliases??[]).map(a=>text(a,'alias',240))])]
    if(aliases.length)capture.aliases=aliases.slice(0,40)
    if(!capture.capturedAt&&row.createdAt)capture.capturedAt=row.createdAt
    return {key:'F95:'+id,provider:'F95',providerId:id,threadId:id,title,kind:'discovered',state:'watchlist',
        revision:1,decision:'unresolved',card:{capture,...(Object.keys(edits).length&&{edits})}}
}
function additions(source,destination) {
    const tracked=trackedThreads(source),held=trackedThreads(destination)
    for(const row of destination.discoveries)if(row.threadId)held.add(row.threadId)
    const places=new Set([
        ...(destination.readingLinks??[]).map(row=>row.entry.url),
        ...destination.items.map(row=>row.exactResume?.resume?.url),
        ...destination.sources.map(row=>row.capture?.resumeUrl),
        ...destination.observations.map(row=>row.resumeUrl),
    ].filter(Boolean))
    const eligible=new Map()
    let existing=0,excluded=0
    for(const [n,row] of source.discoveries.entries()){
        if(row.kind!=='discovered'||row.state!=='watchlist'||row.provider!=='F95'||!row.threadId||
            row.decision==='rejected'||row.rejectedEntities.length||tracked.has(row.threadId)){
            excluded++
            continue
        }
        if(held.has(row.threadId)){existing++;continue}
        try{eligible.set('g'+n,privateGame(row))}
        catch(error){
            if(error.code!=='invalid_request')throw error
            excluded++
        }
    }
    for(const [n,row] of (source.readingLinks??[]).entries()){
        if(places.has(row.entry.url)){existing++;continue}
        eligible.set('r'+n,{entry:readingLink(row.entry),capturedAt:row.capturedAt,revision:1})
    }
    return {eligible,existing,excluded}
}
function plan(source,destination) {
    const {eligible,existing,excluded}=additions(source,destination)
    return {keys:[...eligible.keys()],existing,excluded}
}
async function copy(context,source,checksum,keys,read) {
    if(!Array.isArray(keys)||!keys.length||keys.length>50||new Set(keys).size!==keys.length||
        keys.some(k=>typeof k!=='string'||!/^[gr](?:0|[1-9]\d{0,4})$/.test(k)))invalid('selected private pages')
    const {owner,session}=context
    const key='private-copy/'+hash([checksum,[...keys].sort()])
    const prior=await Receipt.findOne({owner,key}).session(session).lean()
    if(prior)return {...prior.response,state:'already-copied'}
    const destination=await read()
    const {eligible}=additions(source,destination)
    const changed=()=>new ApiError(409,'changed_copy','A selected page exists or is unavailable. Preview this file again.')
    if(keys.some(k=>!eligible.has(k)))throw changed()
    const games=[],links=[]
    for(const k of keys){
        const row=eligible.get(k)
        if(k[0]==='g')games.push({...row,user:owner})
        else links.push({...row,owner,digest:hash(row.entry.url)})
    }
    if(games.length)await Observation.insertMany(games,{session,ordered:true})
    if(links.length)await PrivateReading.insertMany(links,{session,ordered:true})
    // A fresh export must still fit, and each selected record must be readable
    // before the transaction commits. The source file remains the full backup.
    const after=await read()
    const missing=plan(source,after).keys
    if(keys.some(k=>missing.includes(k)))throw changed()
    for(const row of games){
        const stored=after.discoveries.find(r=>r.key===row.key)
        if(!stored||stored.state!=='watchlist'||!isDeepStrictEqual(stored.card,row.card))throw changed()
    }
    for(const row of links){
        const stored=after.readingLinks?.find(r=>r.entry.url===row.entry.url)
        if(!isDeepStrictEqual(stored,pick(row,['entry','capturedAt','revision'])))throw changed()
    }
    const response={ownerId:String(owner),state:'copied',checksum,games:games.length,readingLinks:links.length}
    await Receipt.create([{owner,key,digest:checksum,response}],{session})
    return response
}

module.exports={copy,plan}
