const {test} = require('node:test')
const assert = require('node:assert/strict')
const {withSite,api} = require('./fixtures/recoverySite.cjs')
const {Page,Artwork} = require('../models/pageArchive')
const {publicImage} = require('../services/pageArtwork')
const {snapshotPatch} = require('../services/gameCatalog')
const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const {Reference} = require('../models/companion')
const mongoose = require('mongoose')
const {setTimeout:delay} = require('node:timers/promises')

test('artwork writers share capacity and recover when space becomes available',async()=>{
    const {artworkBudget}=require('../services/artworkBudget')
    let time=0, checks=0, dataSize=1024*1024-12000
    const take=artworkBudget(1,async()=>{
        checks++
        return {dataSize,indexSize:1000}
    },()=>time)
    assert.deepEqual(await Promise.all([take(6000),take(6000)]),[true,false])
    assert.equal(checks,1)
    assert.equal(await take(),false)
    time=11000
    dataSize=1024*1024-500
    assert.equal(await take(),false)
    time=22000
    dataSize=0
    assert.equal(await take(6000),true)
    assert.equal(checks,3)
})

test('archived PNGs retain dimensions and pixels while using less space',async()=>{
    const sharp=require('sharp')
    const input=await sharp({create:{width:1100,height:400,channels:4,background:'#2288aaff'}})
        .png({compressionLevel:0}).toBuffer()
    const result=await require('../services/pageArtwork').pageRendition(input,'image/png')
    assert.equal(result.originalSize,input.length)
    assert.equal(result.mime,'image/webp')
    assert.ok(result.bytes.length<input.length)
    const rgba=bytes=>sharp(bytes).ensureAlpha().raw().toBuffer({resolveWithObject:true})
    assert.deepEqual(await rgba(result.bytes),await rgba(input))
})

test('large game banners keep a bounded offline rendition with source and stored sizes',async()=>{
    const sharp=require('sharp')
    const source=await sharp({create:{width:1920,height:1080,channels:3,noise:{type:'gaussian',mean:128,sigma:42}}})
        .avif({quality:63,effort:0}).toBuffer()
    const result=await require('../services/pageArtwork').gameRendition(source,'image/avif')
    assert.equal(result.originalSize,source.length)
    assert.equal(result.mime,'image/webp')
    assert.match(result.storedHash,/^[a-f0-9]{64}$/)
    const {width,height}=await sharp(result.bytes).metadata()
    assert.deepEqual([width,height],[1440,810])
})

test('artwork boundaries and partial game refresh retain prior facts and protected artwork',()=>{
    const gif='https://media.giphy.com/media/Test123/giphy.gif'
    assert.equal(publicImage(gif),gif)
    assert.equal(publicImage(gif.replace('giphy.gif','other')),undefined)
    for (const url of ['https://127.0.0.1/a','https://s4.anilist.co.evil.test/a','file:///a',
        'https://u:p@s4.anilist.co/a','https://s4.anilist.co:81/a','https://unknown.test/art']) assert.equal(publicImage(url),undefined)
    assert.equal(publicImage('https://s4.anilist.co/cover.png?token=secret'),'https://s4.anilist.co/cover.png')
    const old={image:'/api/catalog/artwork/'+'a'.repeat(64),description:'Story',tags:['Good'],currentVersion:'1.1',
        rating:{average:4.8,count:50,scale:5},developer:'Studio',status:'completed'}
    const latest=snapshotPatch({metadata:{currentVersion:'1.2',image:'',tags:[],description:'',
        developer:null,status:'unknown',rating:{average:null,count:0}}},old)
    assert.deepEqual(latest.metadata,{...old,currentVersion:'1.2',imageUnavailable:false})
})

test('normal catalog pages, filters, artwork and shared game survive restart with every provider blocked',()=>withSite(
    async ({account,restart,getOrigin,calls,send})=>{
        const site=(mode)=>restart('',false,'http://127.0.0.1:1',mode)
        const owner=await account('page-archive-owner'),visitor=await account('page-archive-visitor')
        const path='/api/catalog/'
        const get=url=>send(url)
        await site('full')
        const cases=[
            ['anime','ANIME','ANILIST','913','episodes'],['manga','MANGA','ANILIST','914','chapters'],
            ['movie','MOVIE','TMDB','915','movie'],['tv','TV','TMDB','916','episodes'],['book','BOOK','OPENLIBRARY','OL917W','books'],
        ]
        const checks=[],images=new Map()
        async function readImage(url) {
            assert.match(url,/^\/api\/catalog\/artwork\/[a-f0-9]{64}$/)
            const response=await fetch(getOrigin()+url,{cache:'no-store'})
            assert.equal(response.status,200)
            assert.equal(response.headers.get('content-type'),'image/png')
            return Buffer.from(await response.arrayBuffer()).toString('base64')
        }
        for (const [domain,mediaType,source,mediaId,progressUnit] of cases) {
            const url=path+domain+'/'+mediaId
            const original=await get(url+'?detail=full')
            const title=original.title.userPreferred
            const added=await send('/api/media-list',owner.website,{mediaType,source,mediaId,progressUnit,title,
                rating:9,status:['MANGA','BOOK'].includes(mediaType)?'reading':'watching',progress:3,
                catalogEvidence:{synopsis:'First account details',aliases:['Seed alias']}},201)
            const page=await get(url+'?detail=full')
            assert.equal(page.workId,added.binding.mediaId)
            assert.equal(page.archive.provider,source)
            assert.equal(page.archive.artworkPending,0)
            assert.equal(page.description,original.description)
            assert.deepEqual(page.title,original.title)
            assert.equal(page.averageScore,original.averageScore)
            assert.deepEqual(page.genres,original.genres)
            assert.equal(page.staff.edges.length,original.staff.edges.length)
            assert.equal(page.characters.edges.length,original.characters.edges.length)
            for (const value of [page.coverImage.large,page.bannerImage,page.staff.edges[0]?.node.image?.medium,
                page.characters.edges[0]?.node.image?.medium,page.characters.edges[0]?.voiceActors?.[0].image?.medium].filter(Boolean)) {
                images.set(value,await readImage(value))
            }
            assert.doesNotMatch(JSON.stringify(page),/trackingId|resumeUrl|companionPrivate|personalTags|access_token|privateExactResume/)
            checks.push({page,url})
        }
        const input={savedWorkRevision:1,existing:'skip',rows:[{baseRevision:0,patch:{visibility:'private',status:'planning'},
            media:{kind:'GAME',title:'Thread 99102',allowPublicPlaceholder:true,externalRefs:[{provider:'F95',domain:'GAME',externalId:'99102'}]}}]}
        const response=await send(api+'/imports',owner.browser,input)
        const saved=response.results[0].outcome.saved
        const gameUrl=path+'games/'+saved.mediaId
        const source=await Source.findOne({externalId:'99102'}).lean()
        assert.equal((await get(gameUrl)).coverImage.large,'')
        assert.match(source.metadata.image,/^\/api\/catalog\/artwork\//)
        await Entity.updateOne({_id:saved.mediaId},{$set:{adult:'non-adult','overrides.title':'Curated title'}})
        const game=await get(gameUrl)
        assert.equal(game.description,'Story of the archived game')
        assert.equal(game.title.english,'Curated title')
        assert.equal(game.sources[0].metadata.currentVersion,'1.5')
        assert.equal(game.sources[0].metadata.rating.average,4.7)
        images.set(game.coverImage.large,await readImage(game.coverImage.large))
        const evidence=await send(api+'/game-cleanup-evidence',owner.browser,{threads:['99102']})
        assert.equal(evidence.rows[0].pageReady,true)
        assert.equal(evidence.rows[0].verification,'verified')
        assert.equal((await send(api+'/game-cleanup-evidence',visitor.browser,{threads:['99102']})).rows[0].trackingId,undefined)
        assert.equal(await Page.countDocuments({savedAt:{$ne:null}}),5)
        assert.equal(await Artwork.countDocuments(),1)
        await site('blocked')
        const before=calls.length
        for (const {url,page} of checks) {
            assert.deepEqual(await get(url+'?detail=full'),page)
            assert.deepEqual(await get(url.slice(0,url.lastIndexOf('/')+1)+page.workId+'?detail=full'),page)
            assert.deepEqual(await get(url),page)
            const work=await get(path+'works/'+page.workId)
            assert.equal(work.snapshot.description,page.description)
            assert.equal(work.snapshot.bannerImage,page.bannerImage)
        }
        assert.deepEqual(await get(gameUrl),game)
        for (const [url,bytes] of images) assert.equal(await readImage(url),bytes)
        const [match]=await get(path+'manga/search?search=Discovery&genre=Mystery&exclude=Horror&year=2024&sort=SCORE_DESC')
        assert.deepEqual(match,checks[1].page)
        assert.deepEqual(await get(path+'manga/search?genre=Drama&exclude=Mystery'),[])
        assert.deepEqual(await get(path+'tv/genres'),[{name:'Discovery'}])
        assert.equal(calls.length,before)
        const target=checks[1]
        const uri=target.url+'/refresh'
        const denied=await fetch(getOrigin()+uri,{method:'POST',headers:{Authorization:'Bearer '+visitor.website}})
        assert.equal(denied.status,404)
        const budget=mongoose.connection.collection('gameProviderBudgets')
        const clearBudget=()=>budget.updateOne({_id:'PAGE:ANILIST'},{$set:{nextAt:new Date(0)}})
        await send(uri,owner.website,{},503)
        assert.deepEqual(await get(target.url),target.page)
        await site('mismatch')
        await clearBudget()
        await send(uri,owner.website,{},503)
        assert.deepEqual(await get(target.url),target.page)
        await site('partial')
        await clearBudget()
        const originalSources=(await Page.findById(target.page.entityRef.key).lean()).artwork
        assert.ok(originalSources.length>=4)
        const partial=await send(uri,owner.website,{})
        assert.deepEqual((await Page.findById(target.page.entityRef.key).lean()).artwork,originalSources)
        for (const key of ['description','averageScore','genres','staff','characters','startDate','coverImage','bannerImage','tags']) {
            assert.deepEqual(partial[key],target.page[key],key)
        }
        assert.equal(partial.popularity,4321)
        await site('blocked')
        assert.deepEqual(await get(target.url+'?detail=full'),partial)
        assert.equal((await send('/api/work-tracking/'+target.page.workId,owner.website)).binding.tracking.rating,9)
    }))

test('an unwarmed save repairs only its exact provider ID after a restart',()=>withSite(
    async ({account,restart,send,calls})=>{
        const owner=await account('queued-repair')
        const added=await send('/api/media-list',owner.website,{mediaType:'ANIME',source:'ANILIST',mediaId:'981',
            progressUnit:'episodes',title:'Thin record',status:'watching',progress:1,rating:7},201)
        const key='ANILIST:ANIME:981'
        const job=await Page.findById(key).lean()
        assert.equal(String(job.mediaId),added.binding.mediaId)
        assert.ok(job.nextAttempt && !job.savedAt)
        await restart('',false,undefined,'repair')
        const deadline=Date.now()+25000
        while (!(await Page.exists({_id:key,savedAt:{$ne:null}})) && Date.now()<deadline) await delay(250)
        assert.equal(await Page.countDocuments({savedAt:{$ne:null}}),1)
        assert.equal(calls.filter(row=>row.provider==='page-graphql.anilist.co').length,1)
        await restart('',false,undefined,'blocked')
        const page=await send('/api/catalog/anime/981?detail=full')
        assert.equal(page.workId,added.binding.mediaId)
        assert.equal(page.archive.artworkPending,0)
        assert.equal(page.averageScore,87)
        assert.match(page.bannerImage,/^\/api\/catalog\/artwork\//)
        assert.equal((await send('/api/work-tracking/'+page.workId,owner.website)).binding.tracking.progress,1)
    }))

test('attributed titles from earlier imports are searchable offline before their first detail repair',()=>withSite(
    async ({account,restart,send,calls})=>{
        const {owner}=await account('thin-import-owner')
        const catalog={kind:'MANGA',metadataSnapshot:{attribution:'Example catalog'},titleKeys:['archived edition']}
        const shared=await Entity.create({...catalog,title:'Archived Edition'})
        const hidden=await Entity.create({...catalog,title:'Archived private copy',provisionalOwner:owner})
        const reference=(entity,id,owner)=>({owner,provider:'ANILIST',domain:'MANGA',externalId:id,
            key:'ANILIST:MANGA:'+id,mediaId:entity._id})
        await Reference.create([reference(shared,'982',null),reference(hidden,'983',owner)])
        await restart('',false,undefined,'blocked')
        const before=calls.length
        const [row,...remaining]=await send('/api/catalog/manga/search?search=archived')
        assert.equal(row.title.english,'Archived Edition')
        assert.equal(row.workId,shared.id)
        assert.equal(row.entityRef.externalId,'982')
        assert.equal(row.metadataSnapshot.attribution,'Example catalog')
        assert.equal(remaining.length,0)
        assert.equal(calls.length,before)
        assert.equal(await Page.countDocuments(),0)
        await restart('',false,undefined,'full')
        const page=await send('/api/catalog/manga/982?detail=full')
        assert.equal(page.workId,shared.id)
        assert.equal(page.archive.provider,'ANILIST')
        assert.equal(page.averageScore,87)
        assert.equal(await Page.countDocuments(),1)
        await restart('',false,undefined,'blocked')
        assert.deepEqual(await send('/api/catalog/manga/search?search=archived&genre=Drama'),[page])
        assert.equal(await Page.countDocuments(),1)
    }))

test('a saved alternate source fills the normal manga page offline without changing its URL or tracking identity',()=>withSite(
    async ({restart,send,calls})=>{
        const media=await Entity.create({kind:'MANHWA',title:'Saved comic'})
        const ref=(provider,externalId)=>({provider,externalId,domain:'MANGA',key:provider+':MANGA:'+externalId})
        const primary=ref('ANILIST','901'), other=ref('KITSU','902')
        await Reference.create([primary,other].map(row=>({...row,owner:null,mediaId:media._id})))
        await Page.create({_id:other.key,mediaId:media._id,reference:other,savedAt:new Date(),
            detail:{id:'902',source:'KITSU',title:{english:'Saved comic'},description:'Archived synopsis',chapters:25}})
        await restart('',false,undefined,'blocked')
        const before=calls.length
        const result=await send('/api/catalog/manga/901?detail=full')
        assert.equal(result.id,'901')
        assert.equal(result.workId,media.id)
        assert.equal(result.entityRef.key,primary.key)
        assert.equal(result.archive.provider,'KITSU')
        assert.equal(result.description,'Archived synopsis')
        assert.deepEqual(await send('/api/catalog/manga/'+media.id),result)
        assert.deepEqual(await send('/api/catalog/manga/search?search=Saved%20comic'),[result])
        assert.equal(calls.length,before)
    }))
