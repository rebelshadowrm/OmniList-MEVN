const {test} = require('node:test')
const assert = require('node:assert/strict')
const {createServer} = require('node:http')
const {once} = require('node:events')
const mongoose = require('mongoose')
const {MongoMemoryReplSet} = require('mongodb-memory-server-core')
const {gamePageDetails,gamePagePatch,verifiedGameSource,syntheticGameTitle,gameEvidenceProjection,
    gameTitleExpression,gameWorkStateExpression,gameDescriptionProjection} = require('../services/gamePageDetails')
const {Entity,Source,Job,materializeSource,refreshGamePage,saveGameSnapshot,snapshotPatch,summarize,
    enqueueRefresh,gameDetail} = require('../services/gameCatalog')
const {runRefreshJob} = require('../services/gameRefresh')
const {runPageLookup} = require('../services/gamePageLookup')
const Item = require('../models/mediaListItem')
const {sourceIdentity} = require('../utils/gameInput')
const {normalizeVn} = require('../utils/vndbProvider')
const {normalizeThread} = require('../providers/f95')

const vn = sourceIdentity('VNDB','v775')
const f95 = sourceIdentity('F95','9876')
const stamp = new Date('2020-02-02')
const stored = '/api/catalog/artwork/'+'1'.repeat(64)
const thread = { ...f95,_id:'thread',lastSuccessAt:stamp,error:{code:'unavailable'},
    metadata:{title:'Rain House',description:'Public summary',threadId:f95.externalId,threadUrl:f95.url,
        developer:'Blue Studio',currentVersion:'1.0'} }
const work = {...vn,_id:'work',lastSuccessAt:stamp,metadata:{title:'Rain Garden',aliases:['Raingarden']}}

test('removed thread artwork and compact credits survive without verifying a live release',()=>{
    const catalog={_id:'111111111111111111111111',kind:'GAME',title:'Rain House',adult:'non-adult'}
    const archived={...thread,entityId:catalog._id,lastSuccessAt:null,error:{code:'not_found'},
        metadata:{...thread.metadata,description:'A 3D/Sandbox/Strategy game.',developer:'A/B/C',historical:true,image:stored}}
    assert.equal(verifiedGameSource(archived),false)
    assert.equal(summarize(catalog,[archived]).coverImage.large,stored)
    const details=require('../services/privateGameCards').providerDetails(archived)
    assert.equal(details.description,'A 3D, Sandbox, Strategy game.')
    assert.equal(details.developer,'A, B, C')
    archived.metadata.description='Overview. secret: abc'
    assert.equal(require('../services/privateGameCards').providerDetails(archived).description,'Overview.')
})

test('identity, page requirements and releases have distinct evidence, including legacy and failed refreshes',()=>{
    const game = {_id:'111111111111111111111111',kind:'GAME',title:'RG',workState:'identified',classifications:['AVN'],
        aliases:[{title:'Rain',language:'en'}],titleKeys:['rg','historic lookup']}
    for (const bad of [{...thread,lastSuccessAt:null},{...thread,url:'https://example.test'},
        {...thread,metadata:{...thread.metadata,threadId:'9877'}},
        {...thread,metadata:{...thread.metadata,threadUrl:'https://f95zone.to/threads/9877/'}},
        {...work,externalId:'775'},{...work,lastSuccessAt:'invalid'}]) {
        assert.equal(verifiedGameSource(bad),false)
        assert.equal(gamePageDetails(game,[bad]).workState,'details-under-review')
    }
    assert.equal(gamePageDetails(game,[{...thread,entityId:'someone-else'}]).description,'')
    assert.equal(verifiedGameSource(work),true)
    assert.deepEqual(gamePageDetails(game,[work]).missing,['description'])
    assert.equal(summarize(game,[work]).workState,'details-under-review')
    assert.equal(gamePageDetails({...game,title:'F95 9876',overrides:{description:'Approved text'}}).workState,'details-under-review')
    const secondary = {...work,entityId:game._id,metadata:{...work.metadata,description:'VNDB summary',image:stored}}
    const preferredImage = '/api/catalog/artwork/'+'2'.repeat(64)
    const primary = {...thread,entityId:game._id,metadata:{...thread.metadata,image:preferredImage}}
    const visibleGame = {...game,adult:'non-adult'}
    assert.equal(summarize(visibleGame,[secondary,primary]).coverImage.large,preferredImage)
    assert.equal(summarize(visibleGame,[secondary,{...primary,metadata:{...thread.metadata,image:''}}]).coverImage.large,stored)
    assert.equal(gamePageDetails(game,[{...primary,metadata:{...thread.metadata,description:''}},secondary]).description,'VNDB summary')
    const both = gamePageDetails(game,[secondary,primary])
    assert.equal(both.workState,'identified')
    assert.deepEqual(both.provenance,{title:{value:'Rain House',sourceRecordId:'thread'},
        description:{value:'Public summary',sourceRecordId:'thread'}})
    assert.equal(both.developer,'Blue Studio')
    assert.deepEqual(both.classifications,['AVN'])
    assert.deepEqual(gamePageDetails(game,[thread,work],{addVn:true}).classifications,['AVN','VN'])
    assert.deepEqual(both.aliases,[{title:'Rain',language:'en'},{title:'RG'},{title:'Rain Garden'},{title:'Raingarden'}])
    assert.deepEqual(both.titleKeys,['rg','historic lookup','rain house','rain','rain garden','raingarden'])
    assert.deepEqual(gamePagePatch({...game,...both},[thread,work]),{})
    assert.throws(()=>snapshotPatch({...work,externalId:'v800'},work.metadata,vn),{code:'schema_mismatch'})
    assert.throws(()=>snapshotPatch({...work,url:'https://example.test'},work.metadata,vn),{code:'schema_mismatch'})
    assert.throws(()=>snapshotPatch({metadata:{title:'No thread'}},thread.metadata,f95),{code:'schema_mismatch'})
    assert.throws(()=>snapshotPatch(thread,{...thread.metadata,threadId:'100'},f95),{code:'source_conflict'})
    assert.equal(snapshotPatch(thread,{...thread.metadata,threadUrl:'https://f95zone.to/threads/old.9876/'},f95)
        .metadata.threadUrl,f95.url)
})

test('manual overrides win even when identical to a previously suggested title',()=>{
    const game = {title:'RG',workIntakeKey:'desktop-initial',identityRevision:1,
        workState:'details-under-review',overrides:{title:'RG'}}
    assert.equal(syntheticGameTitle(game),true)
    assert.equal(gamePageDetails(game,[thread]).title,'Rain House')
    for (const patch of [{identityRevision:2},{workIntakeKey:''},{provisionalOwner:'private'},
        {workState:'identified'},{overrides:{title:'RG',description:'By hand'}}]) {
        const manual = {...game,...patch}
        assert.equal(syntheticGameTitle(manual),false)
        assert.equal(gamePageDetails(manual,[thread]).provenance.title.manual,true)
    }
    const manual = gamePageDetails({...game,overrides:{title:'New name',description:'Curated summary'}})
    assert.equal(manual.title,'New name')
    assert.equal(manual.workState,'identified')
    assert.equal(manual.provenance.description.manual,true)
})

test('catalog creation, retry, refresh and queued matches use the same page requirements',async t=>{
    const mongo = await MongoMemoryReplSet.create({replSet:{count:1}})
    const server = createServer((req,res)=>{
        res.setHeader('Content-Type','application/json')
        if (req.url.startsWith('/fast')) return res.end(JSON.stringify({9876:1700000000}))
        if (req.url.startsWith('/full/9876?')) return res.end(JSON.stringify({name:'Rain House',version:'1.5',developer:'Blue Studio'}))
        res.writeHead(404).end()
    })
    const env = ['F95_PROVIDER','F95_INDEXER_URL','OMNILIST_GAME_ENROLLMENT_PROVIDERS'].map(k=>[k,process.env[k]])
    t.after(async ()=>{
        if (server.listening) await new Promise(resolve=>server.close(resolve))
        await mongoose.disconnect()
        await mongo.stop()
        for (const [key,value] of env) if (value == null) delete process.env[key]; else process.env[key] = value
    })
    await mongoose.connect(mongo.getUri())
    await Promise.all([Entity.init(),Source.init(),Job.init(),Item.init()])
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    process.env.F95_PROVIDER = 'self-hosted'
    process.env.F95_INDEXER_URL = 'http://127.0.0.1:'+server.address().port
    process.env.OMNILIST_GAME_ENROLLMENT_PROVIDERS = 'VNDB'
    const owner = new mongoose.Types.ObjectId()
    await t.test('compact per-source and delta projections agree with detail reads without returning long text',async()=>{
        const body = 'Public description '.repeat(1200)
        const cases = [
            [{workState:'identified'}],
            [{workState:'identified',identityRevision:2,snapshot:{description:body}}],
            [{workState:'identified',identityRevision:2,snapshot:{description:body},overrides:{description:''}}],
            [{workState:'identified',identityRevision:2,snapshot:{description:' N/A '}}],
            [{workState:'details-under-review',identityRevision:2,snapshot:{description:body}}],
            [{workState:'identified',identityRevision:1,snapshot:{description:body}}],
            [{overrides:{description:'unknown'}}],
            [{overrides:{description:body}}],
            [{title:'F95 82738',overrides:{description:body}}],
            [{},{}],
            [{},{description:' Unknown '}],
            [{},{description:body,title:'   Provider name   '}],
            [{},{description:body}, {lastSuccessAt:null}],
            [{},{threadId:'100',description:body}],
            [{},{title:'',description:body}],
            [{overrides:{title:'Edited',description:'  '}},{description:body}],
            [{overrides:{description:body}},{description:''}],
            [{title:'Unidentified game',overrides:{title:'Unidentified game'},workIntakeKey:'new',
                identityRevision:1,workState:'details-under-review'},{description:body}],
            [{title:'Unidentified game',overrides:{title:'Unidentified game'},workIntakeKey:'old',
                identityRevision:2,workState:'details-under-review'},{description:body}],
            [{title:'VNDB v41000'},{description:body},{source:'VNDB'}],
            [{title:'Other title'},{description:body},{source:'VNDB',url:'https://example.test'}],
            [{title:'Original'},{description:body},{},true],
            [{title:'Original',overrides:{title:'  Chosen by editor  '}},{description:body},{},true],
            [{title:'Original'},{description:body,threadId:'501'},{},true],
        ]
        const states = new Map()
        for (const [idx,[fields,metadata,patch,alsoVn]] of cases.entries()) {
            const game = await Entity.create({title:'From installation',...fields})
            const sources = []
            if (metadata) {
                const identity = sourceIdentity(patch?.source ?? 'F95',String(41000+idx))
                sources.push(await Source.create({...identity,entityId:game._id,lastSuccessAt:stamp,...patch,
                    metadata:{title:'Provider name',threadId:identity.externalId,threadUrl:identity.url,...metadata}}))
            }
            if (alsoVn) for (const offset of [800,700]) {
                const identity = sourceIdentity('VNDB',String(offset+idx))
                sources.push(await Source.create({...identity,entityId:game._id,lastSuccessAt:stamp,
                    metadata:{title:'VN title '+offset}}))
            }
            const page = gamePageDetails(game,sources)
            states.set(String(game._id),{title:page.title,state:page.workState})
        }
        const results = await Entity.aggregate([
            {$lookup:{from:Source.collection.name,as:'providers',localField:'_id',foreignField:'entityId',
                pipeline:[{$sort:{source:1,externalId:1}},{$project:{provider:'$source',title:'$metadata.title',evidence:gameEvidenceProjection(),
                    marker:gameDescriptionProjection('$metadata.description')}}]}},
            {$project:{state:gameWorkStateExpression('$$ROOT','$providers'),title:gameTitleExpression('$$ROOT','$providers'),providers:1,
                manual:gameDescriptionProjection('$overrides.description')}},
        ])
        assert.equal(results.length,cases.length)
        for (const {_id,title,state,providers,manual} of results) {
            assert.deepEqual({title,state},states.get(String(_id)))
            assert.match(manual,/^(?:1)?$/)
            for (const {marker} of providers) assert.match(marker,/^(?:1)?$/)
        }
        assert.doesNotMatch(JSON.stringify(results),/Public description/)
    })
    await t.test('a successful VNDB identity can await a description and later enrich the same record',async()=>{
        const id = await materializeSource(vn,normalizeVn({id:'v775',title:'Early name',aliases:['E'] }),owner)
        const initial = await Entity.findById(id).lean()
        assert.equal(initial.workState,'details-under-review')
        assert.deepEqual(initial.aliases,[{title:'E'}])
        const source = await Source.findOne({entityId:id}).lean()
        const full = normalizeVn({id:'v775',title:'Published name',description:'Full text',
            aliases:['E','Other'],developers:[{name:'Studio'}]})
        assert.equal(String(await materializeSource(vn,full,owner)),String(id))
        const page = await Entity.findById(id).lean()
        assert.equal(page.workState,'identified')
        assert.deepEqual(page.classifications,['VN'])
        assert.equal(page.developer,'Studio')
        assert.equal(page.title,'Published name')
        assert.deepEqual(page.aliases.map(alias=>alias.title),['E','Early name','Other'])
        assert.deepEqual(page.titleKeys,['early name','e','published name','other'])
        const latest = await Source.findOne({entityId:id}).lean()
        assert.equal(String(latest._id),String(source._id))
        assert.equal(latest.linkedAt.toISOString(),source.linkedAt.toISOString())
        await assert.rejects(materializeSource(vn,{...full,externalId:'v776'},owner),{code:'schema_mismatch'})
        await materializeSource(vn,null,owner)
        assert.deepEqual(await Source.findById(source._id).lean(),latest)
        assert.deepEqual(await Entity.findById(id).lean(),page)
        await Entity.updateOne({_id:id},{$set:{classifications:[],identityRevision:2}})
        await refreshGamePage(id)
        assert.deepEqual((await gameDetail(id)).classifications,[])
    })
    await t.test('the refresh worker preserves user state and a concurrently repaired cover, even on a partial response',async()=>{
        const id = await materializeSource(f95,null,owner,{title:'Engine Name'})
        const source = await Source.findOne({entityId:id})
        await Entity.updateOne({_id:id},{$set:{gameEngine:'Unity',classifications:['AVN'],packageCover:stored,
            aliases:[{title:'Original',language:'en'}],titleKeys:['original','engine name']}})
        const {insertedId} = await Item.collection.insertOne({user:owner,catalogEntityId:id,rating:9,progress:67,
            notes:'private',installedVersion:{sourceRecordId:source._id,value:'1.0',platform:'Linux'}})
        const before = await Item.collection.findOne({_id:insertedId})
        await enqueueRefresh(source,true)
        assert.equal(await runRefreshJob(),true)
        assert.equal((await Job.findById(source._id)).state,'done')
        const page = await Entity.findById(id).lean()
        assert.equal(page.workState,'details-under-review')
        assert.equal(page.title,'Rain House')
        assert.equal(page.developer,'Blue Studio')
        const stale = await Source.findById(source._id).lean()
        assert.equal(stale.metadata.currentVersion,'1.5')
        await Source.updateOne({_id:source._id},{$set:{'metadata.image':stored,'metadata.platforms.linux':'1.0',
            'metadata.extra':{credits:['Studio']}}})
        const full = normalizeThread({name:'Rain House',description:'Enriched summary',version:'1.6'},'9876','fixture')
        const refreshed = await saveGameSnapshot(stale,full)
        assert.equal(refreshed.metadata.image,stored)
        assert.equal(refreshed.metadata.platforms.linux,'1.0')
        assert.deepEqual(refreshed.metadata.extra,{credits:['Studio']})
        await refreshGamePage(id)
        const final = await Entity.findById(id).select('+packageCover').lean()
        assert.equal(final.workState,'identified')
        assert.equal(final.gameEngine,'Unity')
        assert.equal(final.packageCover,stored)
        assert.deepEqual(final.classifications,['AVN'])
        assert.deepEqual(final.aliases,[{title:'Original',language:'en'},{title:'Engine Name'}])
        assert.deepEqual(await Item.collection.findOne({_id:insertedId}),before)
        assert.equal((await gameDetail(id)).description,'Enriched summary')
        await Entity.updateOne({_id:id},{$set:{'overrides.title':'Reviewed','overrides.description':'Manual summary'}})
        await refreshGamePage(id)
        const reviewed = await gameDetail(id)
        assert.equal(reviewed.title.english,'Reviewed')
        assert.equal(reviewed.description,'Manual summary')
        const renamed = normalizeThread({name:'Rain Manor',version:'2',description:'Formerly known as River Cottage'},'9876','fixture')
        const changed = await saveGameSnapshot(refreshed,renamed)
        assert.deepEqual(changed.previousTitles,['Rain House'])
        const again = await saveGameSnapshot(changed,renamed)
        assert.deepEqual(again.previousTitles,['Rain House'])
        assert.ok((await gameDetail(id)).aliases.includes('Rain House'))
        await refreshGamePage(id)
        const renamedPage = await Entity.findById(id).lean()
        assert.ok(renamedPage.aliases.some(a=>a.title==='Rain House'))
        assert.ok(renamedPage.titleKeys.includes('rain house'))
        assert.ok(renamedPage.titleKeys.includes('river cottage'))
        assert.ok(renamedPage.aliases.some(a=>a.title==='River Cottage'))
        assert.ok(!gamePageDetails({title:'Reviewed'},[{...again,lastSuccessAt:null}])
            .aliases.some(alias=>alias.title==='Rain House'))
    })
    await t.test('verified VNDB queue results preserve true overrides and flag absent descriptions',async()=>{
        const {importCanonicalGames} = require('../services/companion')
        const {enrollmentRow} = require('../utils/gameEnrollmentInput')
        for (const revision of [1,2]) {
            const title = 'Meadow '+revision, user = new mongoose.Types.ObjectId()
            const save = async (key,row) => (await importCanonicalGames(user,key,
                {existing:'skip',rows:[enrollmentRow(row)]})).results[0].outcome.saved
            // Use the actual publisher and receipt, including the older two-step
            // private-to-public path, rather than a detached queued entity.
            const first = await save('desktop-create-'+revision,{baseRevision:0,media:{kind:'GAME',title,
                localKey:'desktop-install:'+String(revision).repeat(64),...(revision===1
                    ? {allowPublicPlaceholder:true,developer:'Studio Blue'} : {allowPrivatePlaceholder:true})},
                patch:{visibility:revision===1?'public':'private'}})
            if (revision===1) {
                await Entity.updateOne({_id:first.mediaId},{$set:{'overrides.title':title}})
            } else {
                await save('desktop-publish-2',{trackingId:first.trackingId,baseRevision:first.trackingRevision,
                    media:{kind:'GAME',id:first.mediaId,developer:'Studio Blue'},patch:{visibility:'public'}})
            }
            const game = await Entity.findById(first.mediaId).lean()
            assert.equal(game.identityRevision,revision)
            const result = normalizeVn({id:'v80'+revision,title,developers:[{name:'Studio Blue'}],aliases:['Other name']})
            assert.equal(await runPageLookup(async()=>({results:[result],more:false})),true)
            const saved = await Entity.findById(game._id).select('+vndbLookup').lean()
            assert.equal(saved.vndbLookup.state,'verified')
            assert.equal(saved.workState,'details-under-review')
            assert.equal(saved.overrides?.title,revision === 1 ? undefined : title)
            assert.deepEqual(saved.aliases,[{title:'Other name'}])
            assert.equal(await Source.countDocuments({entityId:game._id}),1)
            assert.equal((await gameDetail(game._id)).workState,'details-under-review')
        }
    })
})
