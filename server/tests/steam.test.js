const test=require('node:test')
const assert=require('node:assert/strict')
const {once}=require('node:events')
const express=require('express')
const mongoose=require('mongoose')
const jwt=require('jsonwebtoken')
const {MongoMemoryReplSet}=require('mongodb-memory-server-core')
const steam=require('../providers/steam')
const {publicImage}=require('../services/pageArtwork')

const tags=[{tagid:19,name:'Action'},{tagid:1625,name:'Puzzle'},{tagid:3799,name:'Visual Novel'},
    {tagid:6650,name:'Nudity'}]
const game=(appid,overrides={})=>({appid,id:appid,name:'Puzzle '+appid,success:1,item_type:0,type:0,visible:true,
    tagids:[1625,19],basic_info:{short_description:'A puzzle game',developers:[{name:'Creator'}]},
    reviews:{summary_filtered:{percent_positive:96,review_count:135}},
    assets:{library_capsule:'library_600x900.jpg'},...overrides})

function fixture(items,calls=[]) {
    return steam.createSteamProvider(async raw=>{
        const url=new URL(raw)
        assert.equal(url.origin,'https://api.steampowered.com')
        if (url.pathname.includes('GetTagList')) return {response:{tags}}
        calls.push(JSON.parse(url.searchParams.get('input_json')))
        return {response:{store_items:items,metadata:{total_matching_records:items.length}}}
    },(_,fn)=>fn())
}

test('Steam discovery excludes visual novels, mature content, DLC and invalid identities before returning cards',async()=>{
    const calls=[]
    const provider=fixture([game(1),game(2,{tagids:[3799]}),game(3,{content_descriptorids:[1]}),
        game(4,{type:4}),game(5,{id:7}),game(6,{tagids:[6650]}),game(7,{visible:false})],calls)
    const result=await provider.browse({search:'Puzzle',genre:['Puzzle']})
    assert.deepEqual(result.genres,['Action','Puzzle'])
    assert.equal(calls[0].search_term,'Puzzle')
    assert.deepEqual(calls[0].filters.tagids_must_match,[{tagids:[1625]}])
    assert(calls[0].filters.tagids_exclude.includes(3799))
    assert.deepEqual(result.results.map(r=>r.externalId),['1'])
    const detail=await provider.detail('1',{allAges:true})
    assert.equal(calls.length,1)
    assert.equal(detail.metadata.developer,'Creator')
    assert.deepEqual(detail.metadata.rating,{average:96,scale:100,count:135})
    assert.equal(publicImage(detail.metadata.image),'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/1/library_600x900.jpg')
    const adult=await provider.browse({includeAdult:true})
    assert.deepEqual(adult.results.map(r=>r.externalId),['1','3','6'])
    assert.equal((await provider.detail('3')).allAges,false)
    await assert.rejects(provider.detail('3',{allAges:true}),{status:404})
    await assert.rejects(provider.detail('420'),{status:404})
    await assert.rejects(fixture([game(2,{tagids:[3799]})]).detail('2'),{status:404})
    assert.deepEqual((await provider.browse({exclude:['Puzzle']})).results,[])
})

test('Steam browse pages reuse a bounded batch, including simultaneous reads',async()=>{
    const calls=[]
    const provider=fixture(Array.from({length:21},(_,i)=>game(i+1)),calls)
    const [first,second]=await Promise.all([provider.browse(),provider.browse({page:2})])
    assert.equal(first.more,true)
    assert.equal(first.results.length,20)
    assert.equal(second.more,false)
    assert.equal(second.results[0].externalId,'21')
    assert.equal(calls.length,1)
})

test('a Steam preview creates no records, then an authenticated add persists one reusable game and list entry',async t=>{
    process.env.ACCESS_TOKEN_SECRET='steam-test-secret'
    const {Source,Entity}=require('../services/gameCatalog')
    const User=require('../models/user/user')
    const Item=require('../models/mediaListItem')
    const db=await MongoMemoryReplSet.create({replSet:{count:1,ip:'127.0.0.1'}})
    t.after(async()=>{await mongoose.disconnect();await db.stop()})
    await mongoose.connect(db.getUri('steam_disposable'))
    await Promise.all([Source.init(),Entity.init(),User.init(),Item.init()])
    const user=new mongoose.Types.ObjectId()
    await User.collection.insertOne({_id:user,userName:'example',role:'USER'})
    const token=jwt.sign({user:{_id:String(user)}},process.env.ACCESS_TOKEN_SECRET)
    const provider=fixture([game(620,{assets:{}})])
    t.mock.method(steam,'detail',provider.detail)
    t.mock.method(steam,'browse',provider.browse)
    const app=express()
    app.use(express.json())
    app.use('/api/catalog',require('../routes/api/games').router)
    const server=app.listen(0,'127.0.0.1')
    t.after(()=>server.close())
    await once(server,'listening')
    async function request(path,body) {
        const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/catalog/'+path,{
            headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
            ...(body && {method:'POST',body:JSON.stringify(body)})})
        const result=await response.json()
        assert.equal(response.status,body?201:200,result.message)
        return result
    }
    const search='sources/steam/search?genre[]=Puzzle'
    assert.equal((await request(search)).results.length,1)
    const preview=await request('games/steam-620')
    assert.equal(preview.providerPreview,true)
    assert.equal(await Entity.countDocuments(),0)
    const saved=await request('games/import',{source:'STEAM',externalId:'620',title:'Untrusted',allAges:true})
    assert.equal(saved.title.userPreferred,'Puzzle 620')
    assert.equal(saved.binding.tracking.status,'planning')
    assert.equal(saved.adult,'non-adult')
    assert.equal(saved.workState,'identified')
    assert.equal((await request('games/steam-620')).id,saved.id)
    assert.equal((await request(search)).results.length,0)
    const catalog=await request('games/search?classification=GAME&genre[]=Puzzle&paginated=true&sort=score')
    assert.equal(catalog.results[0].id,saved.id)
    assert.equal(catalog.results[0].averageScore,96)
    assert.equal((await request('games/search?classification=VN')).length,0)
    // A second account may save this page without creating a storefront duplicate.
    const other=new mongoose.Types.ObjectId()
    const duplicate=await require('../services/gameCatalog').importGame('STEAM','620',other,{allAges:true})
    assert.equal(String(duplicate.id),saved.id)
    assert.equal(await Entity.countDocuments(),1)
    assert.equal(await Source.countDocuments({source:'STEAM',externalId:'620',entityId:saved.id}),1)
    assert.equal(await Item.countDocuments({user,catalogEntityId:saved.id}),1)
    assert.equal((await request(search+'&direct=true')).results[0].id,saved.id)

    const igdb=require('../providers/igdb')
    const {sourceIdentity}=require('../utils/gameInput')
    const record=id=>({...sourceIdentity('IGDB',id),allAges:true,schemaVersion:1,fetchedVia:'igdb',
        metadata:{title:'Console '+id,slug:'console-'+id,description:'A console release',genres:['Action'],
            platforms:['Console'],...(id==='14'&&{steamAppId:'620'})}})
    t.mock.method(igdb,'detail',async id=>record(id))
    t.mock.method(igdb,'browse',async()=>({results:[record('13'),record('14')],genres:['Action'],more:false}))
    assert.equal((await request('games/igdb-14')).id,saved.id)
    assert.equal((await request('games/igdb-13')).sources[0].url,'https://www.igdb.com/games/console-13')
    assert.equal(await Entity.countDocuments(),1)
    const {importGame}=require('../services/gameCatalog')
    assert.equal(String((await importGame('IGDB','14',other)).id),saved.id)
    await mongoose.connection.collection('gameProviderBudgets').deleteMany({})
    const added=await request('games/import',{source:'IGDB',externalId:'13',allAges:true})
    assert.equal(added.binding.tracking.status,'planning')
    assert.equal(added.sources[0].source,'IGDB')
    assert.equal(added.title.userPreferred,'Console 13')
    assert.equal((await request('games/igdb-13')).id,added.id)
    assert.equal((await request('games/search?classification=GAME&search=Console'))[0].id,added.id)
    assert.equal((await request('sources/igdb/search?direct=true')).results.length,2)
    assert.equal(await Entity.countDocuments(),2)
    assert.equal(await Item.countDocuments({user,catalogEntityId:added.id}),1)
})
