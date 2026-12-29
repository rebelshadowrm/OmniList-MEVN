const {createHash}=require('node:crypto')
const {array,shape,id,invalid,gameKinds}=require('../utils/companionInput')
const Item=require('../models/mediaListItem')
const {Artwork}=require('../models/pageArchive')
const {Entity,Source,pageCover,repairGameImage}=require('./gameCatalog')
const {own,prefix,imageType,publicImage}=require('./pageArtwork')
const {reserveArtwork}=require('./artworkBudget')
const {thumbnail}=require('./thumbnailImage')
const store=require('./artworkStore')
const {verifiedGameSource}=require('./gamePageDetails')

const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
const limit=16
const maxBytes=96*1024
const active={provisionalOwner:null,mergedInto:null,kind:{$in:[...gameKinds,null]}}
const lookupFinished=game=>!game.vndbLookup || ['no-match','review','skipped'].includes(game.vndbLookup.state)

function parse(body) {
    const {rows}=shape(body,['rows'],'game thumbnails')
    const input=array(rows,limit,value=>{
        const item=shape(value,['mediaId','trackingId','known','package'],'thumbnail request')
        const mediaId=id(item.mediaId),trackingId=id(item.trackingId)
        if (item.known!==undefined && (typeof item.known!=='string'||!/^[a-f0-9]{64}$/.test(item.known))) invalid('thumbnail revision')
        const data=item.package
        if (data!==undefined && (typeof data!=='string'||data.length>maxBytes*4/3 ||
            !/^\/9j\/[A-Za-z0-9+/]+=*$/.test(data) || Buffer.from(data,'base64').toString('base64')!==data)) invalid('package thumbnail')
        return {mediaId,trackingId,known:item.known,data}
    },'game thumbnails')
    if (!input.length || input.filter(row=>row.data).length>3 || new Set(input.map(item=>item.mediaId)).size!==input.length ||
        new Set(input.map(item=>item.trackingId)).size!==input.length) invalid('distinct game entries')
    return input
}

// Only the account that created a still-unidentified Desktop work can fill
// its empty artwork slot. A tracking row for somebody else's page is insufficient.
function canSupply(work,entry,sources) {
    return work.kind==='GAME' && work.workState==='details-under-review' && !work.packageCover &&
        !sources.length && lookupFinished(work) && Boolean(work.workIntakeKey) &&
        entry.companion?.gameIntake===work.workIntakeKey
}

async function savePackage(ownerId,work,entry,jpeg) {
    if (!await reserveArtwork(jpeg.length*2)) return
    const hash=digest(jpeg),path=prefix+hash
    const insert=await store.prepare({bytes:jpeg,mime:'image/jpeg',storedAt:new Date(),thumbnail:jpeg})
    let committed
    await Entity.db.transaction(async session=>{
        committed=undefined
        const current=await Item.exists({_id:entry._id,user:ownerId,mediaType:'GAME',catalogEntityId:work._id,
            'companion.gameIntake':work.workIntakeKey}).session(session)
        if (!current || await Source.exists({entityId:work._id}).session(session)) return
        const saved=await Entity.updateOne({...active,_id:work._id,workIntakeKey:work.workIntakeKey,
            workState:'details-under-review',packageCover:null,
            'vndbLookup.state':work.vndbLookup?.state??null},{$set:{packageCover:path}},{session,timestamps:false})
        if (!saved.modifiedCount) return
        await Artwork.updateOne({_id:hash},{$setOnInsert:insert},
            {upsert:true,session})
        committed={source:'package',path}
    })
    return committed
}

async function preview(hash) {
    const record=await Artwork.findById(hash).select('mime objectHash previewHash +bytes')
    if (!record) return
    if (record.previewHash) return store.read(record.previewHash)
    const bytes=await store.original(record)
    if (!bytes.length || bytes.length>4*1024*1024) return
    if (imageType(bytes)!==record.mime) return
    const jpeg=await thumbnail(bytes)
    if (await reserveArtwork(jpeg.length)) await Artwork.updateOne({_id:hash,thumbnail:null,previewHash:null},
        {$set:store.enabled()?{previewHash:await store.write(jpeg)}:{thumbnail:jpeg}})
    return jpeg
}

async function read(ownerId,body) {
    const input=parse(body)
    const rows=input.map(({mediaId})=>({mediaId,state:'unavailable'}))
    const ids=input.map(row=>row.mediaId)
    // Both IDs must describe a game on this exact account. Never follow a
    // redirect or a former installation binding into a different work.
    const [items,works,sources]=await Promise.all([
        Item.find({user:ownerId,mediaType:'GAME',_id:{$in:input.map(i=>i.trackingId)},catalogEntityId:{$in:ids}})
            .select('catalogEntityId +mediaIdentityId +companion').lean(),
        Entity.find({...active,_id:{$in:ids}}).select('kind workState +packageCover +workIntakeKey +vndbLookup').lean(),
        Source.find({entityId:{$in:ids}}).select('entityId source externalId url lastSuccessAt metadata.title '+
            'metadata.threadId metadata.threadUrl metadata.image metadata.historical +artworkRetryAt').lean(),
    ])
    const worklist=[],repairs=[]
    for (const [index,request] of input.entries()) {
        const {mediaId,trackingId}=request
        const entry=items.find(row=>String(row._id)===trackingId && String(row.catalogEntityId)===mediaId &&
            (!row.mediaIdentityId || String(row.mediaIdentityId)===mediaId))
        const work=works.find(row=>String(row._id)===mediaId)
        if (!entry || !work) continue
        const records=sources.filter(row=>String(row.entityId)===mediaId)
        const eligible=canSupply(work,entry,records)
        const cover=pageCover(work,records)
        if (cover) worklist.push({index,request,cover})
        else if (eligible && request.data) {
            let jpeg
            try { jpeg=await thumbnail(Buffer.from(request.data,'base64'),true) } catch { invalid('game cover') }
            worklist.push({index,request,work,entry,jpeg})
        }
        else {
            const repair=records.find(row=>verifiedGameSource(row) &&
                !own.test(row.metadata?.image) && publicImage(row.metadata?.image) &&
                (!row.artworkRetryAt || +row.artworkRetryAt<=Date.now()))
            if (repair) repairs.push(repair)
            rows[index].state=eligible ? 'needs-package' : repair ||
                work.workState==='details-under-review' && !lookupFinished(work) ? 'pending' : 'missing'
        }
    }
    // An image host outage must not stall the list or trigger title searches.
    // repairGameImage claims a per-record lease before any remote image read.
    for (const record of repairs.slice(0,2)) void repairGameImage(record).catch(()=>{})
    const hashes=worklist.flatMap(item=>item.cover ? [item.cover.path.slice(prefix.length)] : [])
    const cache=new Map(hashes.length ? (await Artwork.find({_id:{$in:hashes}}).select('_id +thumbnail'))
        .map(row=>[row.id,row]) : [])
    // Limit the time spent decoding pre-upgrade originals. A cold page can
    // finish caching in the background without holding up other cached rows.
    const cold=new Map(),pending=Symbol('pending')
    let timer,expired=false
    const deadline=new Promise(resolve=>{
        timer=setTimeout(()=>{expired=true;resolve(pending)},7000)
    })
    function legacy(hash) {
        if (expired) return pending
        if (!cold.has(hash)) cold.set(hash,preview(hash).catch(()=>null))
        return Promise.race([cold.get(hash),deadline])
    }
    async function fill() {
        while (worklist.length) {
            const {index,request,work,entry,cover,jpeg:upload}=worklist.shift()
            const selected=cover ?? await savePackage(ownerId,work,entry,upload)
            const row=rows[index]
            if (!selected) {row.state='pending';continue}
            const hash=selected.path.slice(prefix.length)
            const stored=cache.get(hash)
            const revision=digest('thumbnail-v1:'+selected.source+':'+hash)
            if (stored && request.known===revision) {
                Object.assign(row,{state:'unchanged',revision,source:selected.source})
                continue
            }
            const jpeg=upload ?? (stored?.thumbnail?.length ? Buffer.from(stored.thumbnail) : stored && await legacy(hash))
            if (jpeg===pending) {row.state='pending';continue}
            if (!jpeg) {row.state='missing';continue}
            Object.assign(row,{state:'ready',source:selected.source,revision,jpeg:jpeg.toString('base64')})
        }
    }
    try { await Promise.all(Array.from({length:Math.min(worklist.length,2)},fill)) }
    finally { clearTimeout(timer) }
    return {ownerId,revision:1,rows}
}
module.exports={read,limit}
