const {test,before,after} = require('node:test')
const assert = require('node:assert/strict')
const mongoose = require('mongoose')
const {randomUUID} = require('node:crypto')
const {MongoMemoryReplSet} = require('mongodb-memory-server-core')
const Item = require('../models/mediaListItem')
const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const {Change,Account,Reference,Receipt,GameSourceClaim} = require('../models/companion')
const {Observation} = require('../models/discovery')
const {listInterests} = require('../services/gameInterests')
const {sync,changeResource} = require('../services/companion')
const {trackingDelta} = require('../services/companionDelta')
const id = () => new mongoose.Types.ObjectId()
let replica
before(async () => {
    replica = await MongoMemoryReplSet.create({replSet:{count:1,dbName:'companion_delta_test'}})
    await mongoose.connect(replica.getUri())
    await Promise.all([Item,Entity,Source,Change,Account,Reference,Receipt,GameSourceClaim,Observation].map(model=>model.init()))
})
after(async () => {
    await mongoose.disconnect()
    await replica?.stop()
})

async function add(owner,title,kind='GAME') {
    const work = await Entity.create({title,kind,identityRevision:1,workState:'identified'})
    const item = await Item.create({user:owner,mediaType:kind,title,catalogEntityId:work._id,
        mediaIdentityId:work._id,status:'planning',progressUnit:kind==='GAME'?'percent':'chapters'})
    return {work,item}
}

test('unchanged sync loads no tracking or catalog documents, even for the saved-work coverage read', async () => {
    const owner = id()
    const {item,work} = await add(owner,'Park')
    await add(owner,'First Edition','MANGA')
    await Item.updateOne({_id:item._id},{$set:{rating:8,notes:'Keep this',personalTags:['custom'],
        installedVersion:{value:'2',channel:'other',sourceRecordId:id()},savedVersion:{value:'1'},
        playedVersion:{value:'1',platform:'win'},companion:{statusChosen:true}}})
    const source=await Source.create({entityId:work._id,source:'F95',externalId:'88123',url:'https://f95zone.to/threads/88123/',
        metadata:{title:'Park',threadId:'88123',threadUrl:'https://f95zone.to/threads/88123/'}, lastSuccessAt:new Date()})
    const first = await sync(owner,0,100)
    assert.equal(first.changes.length,2)
    const reads = []
    mongoose.set('debug',(collection,op,query)=>{
        if (op==='find' && [Change,Item,Entity].some(m=>m.collection.name===collection)) reads.push({collection,query})
    })
    let next
    try {
        next=await sync(String(owner),first.cursor,100,1,1)
    } finally {mongoose.set('debug',false)}
    assert.deepEqual(next.changes,[])
    assert.equal(next.cursor,first.cursor)
    assert.equal(reads.some(({collection,query})=>collection===Item.collection.name && !query.mediaType),false)
    assert.equal(reads.some(({collection,query})=>collection===Change.collection.name && query.type==='tracking'),false)
    assert.equal(reads.some(({collection,query})=>collection===Entity.collection.name && query._id && !query.workState),false)
    assert.deepEqual(next.gameLinks.byMedia[work.id],['F95'])
    assert.deepEqual(next.gameLinks.chosenPlans,[item.id])
    await Source.updateOne({_id:source._id},{$set:{'metadata.threadId':'88124'}})
    const wrongIdentity=await sync(owner,first.cursor,100,1,1)
    assert.equal(wrongIdentity.gameLinks.byMedia[work.id],undefined)
    await Source.updateOne({_id:source._id},{$set:{'metadata.threadId':'88123'}})
    await Source.updateOne({_id:source._id},{$unset:{lastSuccessAt:1}})
    const noLongerVerified=await sync(owner,first.cursor,100,1,1)
    assert.deepEqual(noLongerVerified.changes,[])
    assert.equal(noLongerVerified.gameLinks.byMedia[work.id],undefined)
    await Source.deleteOne({_id:source._id})
    const cleared=await sync(owner,first.cursor,100)
    assert.equal(cleared.changes.length,1)
    assert.equal(cleared.changes[0].id,item.id)
    assert.deepEqual(cleared.changes[0].value.media.externalRefs,[])
    assert.equal(cleared.changes[0].value.rating,8)
})

test('F95 availability updates on an empty sync without changing list membership or verification',async()=>{
    const owner=id(), {work}=await add(owner,'Archive')
    const url='https://f95zone.to/threads/77089/'
    const source=await Source.create({entityId:work._id,source:'F95',externalId:'77089',url,
        metadata:{title:'Archive',threadId:'77089',threadUrl:url},lastSuccessAt:new Date()})
    const first=await sync(owner,0,100,1,1)
    const check=async (patch,issue,verified=true)=>{
        await Source.updateOne({_id:source._id},patch)
        const page=await sync(owner,first.cursor,100,1,1)
        assert.deepEqual(page.changes,[])
        assert.deepEqual(page.gameLinks.f95Issues,issue ? {[work.id]:[{thread:'77089',issue}]} : {})
        assert.deepEqual(page.gameLinks.byMedia[work.id],verified ? ['F95'] : undefined)
    }
    await check({$set:{error:{code:'not_found',message:'Sensitive provider response'}}},'not-found')
    assert.deepEqual((await sync(id(),0,100,1,1)).gameLinks.f95Issues,{})
    await check({$set:{error:{code:'rate_limited'}}},'failed')
    await check({$unset:{error:1}},null)
    await check({$unset:{lastSuccessAt:1}},'unverified',false)
    await check({$set:{'metadata.historical':true,'error.code':'not_found'}},'historical',false)
})

test('stale chapter projections catch up once without overriding manual progress or other fields',async()=>{
    const owner=id()
    const a=await add(owner,'Reader A','MANGA'),b=await add(owner,'Reader B','MANGA')
    const manual=await add(owner,'Manual','MANGA')
    for (const {item} of [a,b,manual]) await Item.updateOne({_id:item._id},{$set:{
        progress:item===manual.item?0:-1,rating:8.5,notes:'Retain',companion:{resumeChapter:'Ch. 23.5',
            ...(item===manual.item&&{progressOrigin:'manual'})},
    }})
    const start=await sync(owner,0,100)
    await Change.updateMany({owner,resourceId:{$in:[a.item._id,b.item._id]}},{$set:{'value.progress':null}})
    const first=await sync(owner,start.cursor,1)
    assert.equal(first.hasMore,true)
    const next=await sync(owner,first.cursor,1)
    assert.equal(next.hasMore,false)
    for (const row of [...first.changes,...next.changes]){
        assert.equal(row.value.progress,23.5)
        assert.equal(row.value.rating,8.5)
        assert.equal(row.value.notes,'Retain')
        assert.notEqual(row.id,manual.item.id)
    }
    assert.equal(next.cursor,start.cursor+2)
    assert.deepEqual((await sync(owner,next.cursor,100)).changes,[])
    assert.equal((await Item.findById(a.item._id)).progress,-1)
    assert.equal((await Change.findOne({owner,resourceId:manual.item._id})).value.progress,0)
})

test('direct list edits, catalog-only changes, new rows and tombstones resume exactly once across pages',async()=>{
    const owner=id(), other=id()
    const a=await add(owner,'A'), b=await add(owner,'B'), c=await add(owner,'C','MANGA')
    const foreign=await add(other,'Foreign')
    const previous=await sync(owner,0,100)
    const baseline=await sync(other,0,100)
    const d=await add(owner,'D')
    await Item.collection.updateOne({_id:a.item._id},{$set:{rating:9,status:'playing',progress:13,notes:'personal'}})
    await Item.deleteOne({_id:b.item._id})
    await Entity.collection.updateOne({_id:c.work._id},{$set:{title:'New edition'}})
    await Reference.create({mediaId:c.work._id,provider:'KITSU',domain:'MANGA',externalId:'710',key:'KITSU:MANGA:710'})
    await Item.collection.updateOne({_id:foreign.item._id},{$set:{rating:3}})
    const delta=await trackingDelta({owner,session:null})
    assert.deepEqual(delta.pending.map(String).sort(),[a.item.id,c.item.id,d.item.id].sort())
    assert.deepEqual(delta.removed.map(row=>String(row.resourceId)),[b.item.id])
    const page=await sync(owner,previous.cursor,2)
    assert.equal(page.hasMore,true)
    const end=await sync(owner,page.cursor,2)
    assert.equal(end.hasMore,false)
    const changes=new Map([...page.changes,...end.changes].map(row=>[row.id,row]))
    assert.equal(changes.size,4)
    assert.equal(changes.get(a.item.id).value.rating,9)
    assert.equal(changes.get(b.item.id).deleted,true)
    assert.equal(changes.get(c.item.id).value.media.title,'New edition')
    assert.equal(changes.get(c.item.id).value.media.externalRefs[0].provider,'KITSU')
    assert.equal(changes.get(d.item.id).value.media.title,'D')
    assert.deepEqual((await sync(owner,end.cursor,2)).changes,[])
    assert.equal((await sync(other,baseline.cursor,100)).changes[0].value.rating,3)
    await assert.rejects(sync(owner,end.cursor+1,100),error=>error.code==='cursor_reset')
})

test('interest pages deduplicate across the cursor, respect private ownership and leave sync free to write',async()=>{
    const owner=id(),other=id()
    const captured=await add(owner,'Captured game')
    const standalone=await add(owner,'Tracked game')
    const privateGame=await add(owner,'Unverified game')
    const foreign=await add(other,'Another game')
    await Observation.insertMany(Array.from({length:50},(_,i)=>({
        user:owner,provider:'F95',key:'capture-'+i,threadId:String(81001+i),
        kind:'discovered',state:'discovered',title:'Example '+i,
    })))
    const link=(game,externalId)=>Source.create({entityId:game.work._id,source:'F95',externalId,
        url:'https://example.test/'+externalId,lastSuccessAt:new Date(),
        metadata:{title:game.work.title,developer:'Studio',aliases:['Alternate'],currentVersion:'2'}})
    await link(captured,'81001')
    const known=await link(standalone,'81101')
    await link(foreign,'81201')
    const claim=(game,externalId)=>GameSourceClaim.create({owner,externalId,domain:'GAME',provider:'F95',
        trackingId:game.item._id,key:'F95:GAME:'+externalId})
    await claim(standalone,'81101')
    await claim(privateGame,'81102')
    await claim(foreign,'81201')
    await Reference.create({owner,domain:'GAME',provider:'F95',mediaId:privateGame.work._id,
        externalId:'81102',key:'F95:GAME:81102'})
    await Account.create({_id:owner,sequence:14,fence:7})
    const first=await listInterests(String(owner))
    assert.equal(first.rows.length,50)
    assert.ok(first.next)
    assert.equal(first.rows[0].trackingId,captured.item.id)
    const second=await listInterests(owner,first.next)
    assert.equal(second.next,null)
    assert.deepEqual(second.rows.map(r=>r.externalId),['81101','81102'])
    assert.equal(second.rows[0].id,known.id)
    assert.equal(second.rows[0].verified,true)
    assert.equal(second.rows[0].details.developer,'Studio')
    assert.deepEqual(second.rows[0].details.aliases,['Alternate'])
    assert.equal(second.rows[1].privateTracking,true)
    assert.equal(second.rows[1].verified,false)
    assert.equal(second.rows[1].trackingId,null)
    assert.deepEqual((await listInterests(owner,known.id)).rows.map(r=>r.externalId),['81102'])
    assert.equal(first.thread,undefined)
    for (const thread of ['81001','81101','81102']) {
        const one=await listInterests(owner,undefined,thread)
        assert.equal(one.thread,thread)
        assert.equal(one.next,null)
        assert.deepEqual(one.rows,[...first.rows,...second.rows].filter(row=>row.externalId===thread))
    }
    const absent=await listInterests(owner,undefined,'81201')
    assert.equal(absent.thread,'81201')
    assert.deepEqual(absent.rows,[])
    await assert.rejects(listInterests(owner,known.id,'81102'))
    for(const malformed of ['0','',{},['81101'],'81101.0',' 81101','8110100000000000'])
        await assert.rejects(listInterests(owner,undefined,malformed))
    assert.equal((await Account.findById(owner)).fence,7)
    assert.equal(await Observation.countDocuments({user:owner}),50)
})

test('Desktop interest readback needs fewer requests and keeps legacy paging, private scope and a byte limit',async t=>{
    const owner=id(), other=id()
    const start=212401
    const rows=(who,n,padding='')=>Array.from({length:n},(_,i)=>({
        user:who,provider:'F95',key:'capture-'+i,threadId:String(start+i),
        kind:'discovered',state:'watchlist',title:'Game '+i,
        ...(padding&&{card:{capture:{description:padding}}}),
    }))
    await Observation.insertMany(rows(owner,263))
    await Observation.insertMany(rows(other,2))
    let count=0
    mongoose.set('debug',()=>{count++})
    async function all(limit) {
        const before=count, begin=performance.now()
        const data=[]
        let after, requests=0
        do {
            const page=await listInterests(owner,after,undefined,limit)
            data.push(...page.rows)
            assert.ok(++requests<10)
            after=page.next
        } while(after)
        t.diagnostic(JSON.stringify({limit:limit??'legacy',requests,queries:count-before,ms:Math.round(performance.now()-begin)}))
        return {requests,data}
    }
    try {
        const legacy=await all()
        const current=await all('250')
        assert.equal(legacy.requests,6)
        assert.equal(current.requests,2)
        assert.deepEqual(current.data,legacy.data)
        assert.equal(current.data.length,263)
        assert.equal(new Set(current.data.map(row=>row.id)).size,263)
    } finally {mongoose.set('debug',false)}
    for(const limit of ['0','51','250.0','100000','+250',['250'],{}])
        await assert.rejects(listInterests(owner,undefined,undefined,limit))
    const dense=id()
    await Observation.insertMany(rows(dense,250,'語'.repeat(2900)))
    const first=await listInterests(dense,undefined,undefined,'250')
    assert.ok(first.rows.length>0&&first.rows.length<250)
    assert.ok(Buffer.byteLength(JSON.stringify(first))<2*1024*1024)
    assert.equal(first.next,first.rows.at(-1).id)
    const second=await listInterests(dense,first.next,undefined,'250')
    assert.equal(second.next,null)
    assert.equal(new Set([...first.rows,...second.rows].map(r=>r.id)).size,250)
})

test('a newer website edit fences a stale Desktop write and relinking cannot bypass an existing tracking',async()=>{
    const owner=id(), a=await add(owner,'Alpha'), b=await add(owner,'Beta')
    const initial=await sync(owner,0,100)
    const before=initial.changes.find(row=>row.id===a.item.id)
    await Item.collection.updateOne({_id:a.item._id},{$set:{rating:7}})
    const change=(baseRevision,mediaId)=>changeResource(owner,'USER',randomUUID(),{
        id:a.item.id,type:'tracking',patch:{rating:4},baseRevision,mediaId,
    })
    await assert.rejects(change(before.revision),error=>error.code==='revision_conflict')
    const updated=await sync(owner,initial.cursor,100)
    assert.equal(updated.changes[0].value.rating,7)
    await assert.rejects(change(updated.cursor,b.work.id),error=>error.code==='duplicate_tracking')
    assert.equal((await Item.findById(a.item._id)).rating,7)
    assert.deepEqual((await sync(owner,updated.cursor,100)).changes,[])
})
