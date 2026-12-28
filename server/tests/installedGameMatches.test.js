const test = require('node:test')
const assert = require('node:assert/strict')
const {withSite,api} = require('./fixtures/recoverySite.cjs')
const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const {sourceIdentity} = require('../utils/gameInput')

test('Desktop reuses verified former names, disambiguates by developer and preserves real conflicts',async()=>{
    await withSite(async({account,send})=>{
        const user=await account('old-names')
        const title='New Harbor',developer='Blue Studio'
        const page=await Entity.create({kind:'GAME',title,aliases:[{title:'Unverified local label'}]})
        const ref=sourceIdentity('F95','77801')
        const source=await Source.create({...ref,entityId:page._id,previousTitles:['Old Harbor'],lastSuccessAt:new Date(),
            metadata:{title,developer,threadId:ref.externalId,threadUrl:ref.url,aliases:['Harbor Days',{title:'Harbor Nights'}]}})
        const match=async(value,credit=developer)=>(await send(api+'/installed-game-matches',user.desktop,
            {games:[{title:value,developer:credit}]})).matches[0]
        for (const name of ['OLD HARBOR','Harbor Days','Harbor Nights']) {
            assert.deepEqual(await match(name),{mediaId:page.id,provider:'F95',externalId:ref.externalId,title:name,developer})
        }
        assert.equal(await match('Unverified local label'),null)
        assert.equal(await match('Old Harbor','Green Studio'),null)
        const other=await Entity.create({kind:'GAME',title:'Old Harbor'})
        assert.equal(await match('Old Harbor'),null)
        await Source.create({...sourceIdentity('VNDB','v42221'),entityId:other._id,lastSuccessAt:new Date(),
            metadata:{title:other.title,developer:'Green Studio'}})
        assert.equal((await match('Old Harbor')).mediaId,page.id)
        assert.equal((await match('Old Harbor','Green Studio')).mediaId,other.id)
        await Source.updateOne({_id:source._id},{$set:{'metadata.threadId':'1'}})
        assert.equal(await match('Old Harbor'),null)
    })
})

test('Desktop checks the catalog then VNDB before creating a work, and does not turn a cooldown into a miss',async()=>{
    await withSite(async({account,send,restart,calls})=>{
        const a=await account('fallback-search')
        await restart(undefined,false,undefined,'blocked',true)
        const cache=Entity.db.collection('gameSearchCache')
        const game={title:'Moon Coast',developer:'Lake Studio'}
        const record={externalId:'v125',metadata:game,fetchedVia:'VNDB',schemaVersion:1}
        const expiresAt=new Date(Date.now()+60000)
        const miss={title:'Missing Game'}
        await cache.insertMany([{_id:'moon coast:1',expiresAt,result:{results:[record],more:false}},
            {_id:'missing game:1',expiresAt,result:{results:[],more:false}}])
        const check=async games=>send(api+'/installed-game-matches',a.desktop,{games,afterSearch:true})
        const before=calls.length
        const found=await check([game,{title:game.title},miss])
        assert.deepEqual(found.lookups,[{state:'verified',provider:'VNDB',externalId:'v125'},
            {state:'review'},{state:'no-match'}])
        assert.equal(await Entity.countDocuments(),0)
        const write=async media=>(await send(api+'/imports',a.desktop,{savedWorkRevision:1,existing:'skip',
            rows:[{media,baseRevision:0,patch:{visibility:'public'}}]})).results[0].outcome.saved
        const matched=await write({kind:'GAME',externalRefs:[{domain:'GAME',provider:'VNDB',externalId:'v125'}]})
        // The VNDB identity is verified and reusable, the description is still absent.
        assert.equal((await Entity.findById(matched.mediaId)).workState,'details-under-review')
        assert.equal(matched.workState,'details-under-review')
        assert.equal(matched.providerRefs[0].externalId,'v125')
        const later=await check([game])
        assert.equal(later.lookups[0].state,'catalog')
        assert.equal(later.matches[0].mediaId,matched.mediaId)
        const local=await write({kind:'GAME',title:miss.title,engine:"Ren'Py",allowPublicPlaceholder:true,
            localKey:'desktop-install:'+'b'.repeat(64)})
        const page=await Entity.findById(local.mediaId).select('+vndbLookup')
        assert.equal(page.workState,'details-under-review')
        assert.equal(page.vndbLookup.state,'no-match')
        await Entity.db.collection('gameProviderBudgets').insertOne({_id:'VNDB',nextAt:expiresAt})
        const waiting=await check([{title:'Another Game'}])
        assert.equal(waiting.lookups[0].state,'waiting')
        assert.ok(waiting.lookups[0].retryAt>Date.now()/1000)
        assert.equal(calls.length,before)
    })
})

test('Desktop can reuse verified catalog works without F95 login, a live lookup, or ambiguous title matches', async()=>{
    await withSite(async ({account,send})=>{
        const a=await account('catalog-first')
        const url=api+'/installed-game-matches'
        const title='Harbor Trail',developer='Cedar Studio'
        const input={title,developer}
        const read=(games,token=a.desktop,status=200)=>send(url,token,{games},status)
        await read([input],null,401)
        await read([input],a.website,403)
        await read([input],a.browser,403)
        for(const invalid of [[],[{title}],Array(26).fill(input),[{...input,path:'X:\\test'}],
            [{...input,title:'X:\\test'}],[{...input,developer:'https://private.test'}]]) await read(invalid,a.desktop,400)
        const create=async(patch={})=>Entity.create({kind:'GAME',title,titleKeys:[title.toLowerCase()],workState:'identified',...patch})
        const page=await create()
        const match=async()=> (await read([input])).matches[0]
        assert.equal(await match(),null)
        const ref=sourceIdentity('F95','119003')
        const source=await Source.create({...ref,entityId:page._id,metadata:{title,developer,threadId:ref.externalId,threadUrl:ref.url}})
        assert.equal(await match(),null)
        await Source.updateOne({_id:source._id},{$set:{lastSuccessAt:new Date()}})
        const expected={mediaId:page.id,title,developer,provider:'F95',externalId:'119003'}
        assert.deepEqual(await read([input,{title,developer:'Other'},{title:title+' II',developer}]),
            {ownerId:a.owner,revision:1,matches:[expected,null,null]})
        await create({provisionalOwner:a.owner})
        await create({workState:'details-under-review'})
        await create({mergedInto:page._id})
        assert.deepEqual(await match(),expected)
        await Entity.updateOne({_id:page._id},{$set:{'overrides.title':'Harbor Trail II'}})
        assert.equal(await match(),null)
        await Entity.updateOne({_id:page._id},{$unset:{'overrides.title':1}})
        await Source.updateOne({_id:source._id},{$set:{'metadata.developer':'Unknown'}})
        assert.equal(await match(),null)
        const other=sourceIdentity('VNDB','v9941')
        await Source.create({...other,entityId:page._id,metadata:{title,developer},lastSuccessAt:new Date()})
        assert.deepEqual(await match(),{...expected,provider:'VNDB',externalId:'v9941'})
        // Older works without indexed title keys must also block an ambiguous match.
        const duplicate=await create({title:title.toUpperCase(),titleKeys:[]})
        assert.equal(await match(),null)
        await Entity.updateOne({_id:duplicate._id},{$set:{mergedInto:page._id}})
        assert.deepEqual(await match(),{...expected,provider:'VNDB',externalId:'v9941'})
        await Source.updateOne({entityId:page._id,source:'VNDB'},{$set:{'metadata.developer':'Anonymous'}})
        assert.deepEqual((await read([{title,developer:'Anonymous'}])).matches,[null])
    })
})
