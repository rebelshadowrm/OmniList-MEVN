const test = require('node:test')
const assert = require('node:assert/strict')
const {randomUUID} = require('node:crypto')
const {withSite,api} = require('./fixtures/recoverySite.cjs')
const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const User = require('../models/user/user')

const body = (...rows) => ({savedWorkRevision:1,existing:'skip',rows})
const game = (letter,title,legacy=false) => ({baseRevision:0,
    media:{kind:'GAME',title,localKey:'desktop-install:'+letter.repeat(64),...(legacy ? {allowPrivatePlaceholder:true} :
        {allowPublicPlaceholder:true,developer:'Example Works',engine:"Ren'Py",aliases:['Second title']})},
    patch:{visibility:legacy?'private':'public',status:legacy?'planning':'playing',rating:9,progress:36,
        notes:'owner notes',installedVersion:{value:'Private installed build'},lastSavedVersion:{value:'Private saved build'}}})
const target = saved => ({trackingId:saved.trackingId,baseRevision:saved.trackingRevision})
const correct = saved => ({...target(saved),media:{id:saved.mediaId,kind:'GAME',developer:'Example Studio',engine:'Unity'},
    patch:{visibility:'public',status:'playing'}})
const complete = (saved,provider,externalId) => ({...target(saved),patch:{},media:{kind:'GAME',completeGamePage:true,
    externalRefs:[{domain:'GAME',provider,externalId}]}})

test('a verified F95 source supplements the same Desktop VNDB page without editing the list item',async()=>{
    await withSite(async({account,restart,send})=>{
        const {sourceIdentity}=require('../utils/gameInput')
        const {rememberGameEvidence}=require('../services/gameCatalog')
        const Item=require('../models/mediaListItem')
        await restart(undefined,false,'http://127.0.0.1:1')
        const a=await account('supplement-owner'), b=await account('supplement-other')
        const write=(entry,status=200,token=a.desktop,key=randomUUID())=>send(api+'/imports',token,body(entry),status,key)
        const title='Harbor: Summer',developer='Example Works'
        const installed=(await write(game('c',title))).results[0].outcome.saved
        const vndb=sourceIdentity('VNDB','v9010')
        await Source.create({...vndb,entityId:installed.mediaId,lastSuccessAt:new Date(),metadata:{title,developer,description:'A summer at the coast.'}})
        await Entity.updateOne({_id:installed.mediaId},{$set:{workState:'identified',vndbLookup:{state:'verified'}},
            $unset:{'overrides.title':1},$inc:{identityRevision:1}})
        const current=async()=> (await send(api+'/sync',a.desktop)).changes.find(c=>c.id===installed.trackingId)
        const before=await current()
        const f95=sourceIdentity('F95','91230')
        const row={trackingId:installed.trackingId,baseRevision:before.revision,patch:{},
            media:{kind:'GAME',addF95Source:true,externalRefs:[{provider:'F95',domain:'GAME',externalId:f95.externalId}]}}
        const cache=patch=>rememberGameEvidence('F95',[{externalId:f95.externalId,metadata:{
            title,developer,threadUrl:f95.url,threadId:f95.externalId,...patch}}])
        const original=()=>Item.findById(installed.trackingId).select('+companion +notes +savedVersion +installedVersion').lean()
        const prior=await original()
        await write({...row,patch:{rating:1}},400)
        await write({...row,media:{...row.media,completeGamePage:true}},400)
        await write({...row,media:{...row.media,developer}},400)
        await write(row,403,a.browser)
        await write(row,403,a.website)
        await write(row,409,b.desktop)
        await write(row,409)
        for(const bad of [{developer:'Someone else'},{title:title+' 2'},{threadId:'1934'}]){
            await cache(bad)
            await write(row,409)
        }
        await cache({})
        await write({...row,baseRevision:before.revision+1},409)
        const twin=await Entity.create({kind:'GAME',title,developer,workState:'identified'})
        await write(row,409)
        await Entity.deleteOne({_id:twin._id})
        const other=await Source.create({...f95,entityId:twin._id,lastSuccessAt:new Date(),metadata:{title,developer}})
        await write(row,409)
        await Source.deleteOne({_id:other._id})
        assert.equal(await Source.countDocuments({entityId:installed.mediaId}),1)
        const key=randomUUID()
        const result=await write(row,200,a.desktop,key)
        assert.deepEqual(await write(row,200,a.desktop,key),result)
        const after=result.results[0].outcome.saved
        assert.equal(after.trackingId,installed.trackingId)
        assert.equal(after.mediaId,installed.mediaId)
        assert.ok(after.trackingRevision>before.revision)
        assert.deepEqual(after.tracking,installed.tracking)
        assert.deepEqual(after.providerRefs.map(r=>[r.provider,r.externalId]).sort(),[['F95','91230'],['VNDB','v9010']])
        assert.deepEqual(await original(),prior)
        const remote=await current()
        assert.equal(remote.value.media.id,installed.mediaId)
        assert.equal(remote.value.media.externalRefs.length,2)
        assert.equal(await Source.countDocuments({entityId:installed.mediaId}),2)
        await write({...row,baseRevision:remote.revision},409)
    })
})
const noDeviceDetails = value => assert.doesNotMatch(JSON.stringify(value),
    /installed|private saved|owner notes|gameIntake|desktop-install|provisionalOwner|localKey|workIntakeKey|save_location|[a-f\d]{64}/i)

test('a corrected Desktop game is a normal catalog and profile entry, with private device details and stable IDs', async()=>{
    await withSite(async ({account,send})=>{
        const a=await account('page-person'),b=await account('page-visitor')
        const profile='/api/profile/'+(await User.findById(a.owner).lean()).userName
        const write=(payload,status=200,token=a.desktop,key=randomUUID())=>send(api+'/imports',token,payload,status,key)
        const old=game('a','Season One',true)
        const before=(await write(body(old))).results[0].outcome.saved
        const repair=correct(before)
        await write(body(repair),409,b.desktop)
        await write(body({...repair,baseRevision:before.trackingRevision+3}),409)
        await write(body({...repair,media:{...repair.media,engine:'C:\\Personal\\Games'}}),400)
        await write(body({...repair,patch:{...repair.patch,rating:1}}),409)
        await send(api+'/catalog/public/'+before.mediaId,null,undefined,404)
        const key=randomUUID()
        const payload=body(repair,game('b','Season Two'))
        const result=await write(payload,200,a.desktop,key)
        assert.deepEqual(await write(payload,200,a.desktop,key),result)
        const [first,second]=result.results.map(row=>row.outcome.saved)
        assert.equal(first.mediaId,before.mediaId)
        assert.equal(first.trackingId,before.trackingId)
        assert.equal(first.tracking.notes,'owner notes')
        assert.equal(first.tracking.installedVersion.value,'Private installed build')
        for (const [index,row] of [first,second].entries()) {
            assert.equal(row.workState,'details-under-review')
            assert.equal(row.tracking.visibility,'public')
            assert.equal(row.tracking.status,'playing')
            assert.equal(row.tracking.progress,36)
            assert.equal(row.tracking.rating,9)
            const page=await send('/api/catalog/games/'+row.mediaId,null)
            assert.equal(page.id,row.mediaId)
            assert.equal(page.developer,index?'Example Works':'Example Studio')
            assert.equal(page.engine,index?"Ren'Py":'Unity')
            assert.equal(page.workState,'details-under-review')
            if (index) assert.deepEqual(page.aliases,['Second title'])
            noDeviceDetails(page)
            noDeviceDetails(await send(api+'/catalog/public/'+row.mediaId,null))
            const personal=await send('/api/library/games/'+row.mediaId,a.website)
            assert.equal(personal._id,row.trackingId)
            assert.equal(personal.notes,'owner notes')
            assert.equal(await send('/api/library/games/'+row.mediaId,b.website),null)
        }
        const retry=await write(body(game('a','Season One'),game('b','Season Two')))
        assert.deepEqual(retry.results.map(row=>row.outcome.saved.trackingId),[first.trackingId,second.trackingId])
        assert.ok(retry.results.every(row=>row.state==='skipped'))
        const legacyRetry=(await write(body(old))).results[0]
        assert.equal(legacyRetry.state,'skipped')
        assert.equal(legacyRetry.outcome.saved.mediaId,first.mediaId)
        assert.equal(legacyRetry.outcome.saved.tracking.visibility,'public')
        const visible=await send(profile+'?includeAdult=true',b.website)
        assert.equal(visible.rows.length,2)
        noDeviceDetails(visible)
        for (const row of visible.rows) {
            assert.equal(row.status,'playing')
            assert.equal(row.rating,9)
            assert.equal(row.progress,36)
            assert.ok([first.mediaId,second.mediaId].includes(row.externalId))
            assert.equal(row.gameLinks,undefined)
        }
        await User.updateOne({_id:a.owner},{$set:{profilePrivate:true}})
        await send(profile+'?includeAdult=true',b.website,undefined,404)
        await send(profile,null,undefined,404)
        assert.equal((await send(profile,a.website)).isOwner,true)
        await User.updateOne({_id:a.owner},{$set:{profilePrivate:false}})
        const own=await send(profile,a.website)
        assert.ok(own.rows.every(row=>row.gameLinks.review && !row.gameLinks.privatePage && row.editable))
        assert.equal((await send(profile,null)).rows.length,0)
        const update={title:'Season One Reviewed',description:'Reviewed public details',reviewComplete:true,adult:'non-adult'}
        const edit='/api/catalog/games/'+first.mediaId
        await send(edit,b.website,update,403,randomUUID(),'PATCH')
        await User.updateOne({_id:b.owner},{$set:{role:'ADMIN'}})
        assert.equal((await send(edit,b.website,update,200,randomUUID(),'PATCH')).workState,'identified')
        const guest=await send(profile,null)
        assert.equal(guest.rows.length,1)
        assert.equal(guest.rows[0].title,update.title)
        const synced=await send(api+'/sync?savedWorkRevision=1&gameLinks=1',a.desktop)
        const reviewed=synced.changes.find(row=>row.id===first.trackingId)
        assert.equal(reviewed.value.workState,'identified')
        assert.equal(synced.gameLinks.byMedia[first.mediaId],undefined)
        assert.equal((await send(profile,a.website)).rows.filter(row=>row.gameLinks.review).length,1)
        const state=await send('/api/library/games/'+second.mediaId,a.website,{status:'completed',progress:100},200,randomUUID(),'PUT')
        assert.equal(state._id,second.trackingId)
        assert.equal(state.status,'completed')
        assert.equal(state.rating,9)
        assert.equal(state.notes,'owner notes')
        await send('/api/library/games/'+second.mediaId,a.website,{status:'planning'},200,randomUUID(),'PUT')
        const chosen=await send(api+'/sync?savedWorkRevision=1&gameLinks=1',a.desktop)
        assert.deepEqual(chosen.gameLinks.chosenPlans,[second.trackingId])
        const revision=chosen.changes.find(row=>row.id===second.trackingId).revision
        await write(body({trackingId:second.trackingId,baseRevision:revision,media:{id:second.mediaId,kind:'GAME'},patch:{status:'playing'}}),409)
    })
})

test('an already-owned source requires review and neither person’s tracking is moved',async()=>{
    await withSite(async({account,send})=>{
        const a=await account('game-creator'),b=await account('game-other')
        const write=(token,row,status=200)=>send(api+'/imports',token,body(row),status)
        const manual={baseRevision:0,media:{kind:'GAME',localKey:'website:'+randomUUID(),title:'Manual Addition',allowPublicPlaceholder:true},
            patch:{visibility:'public'}}
        const fromWeb=(await write(a.website,manual)).results[0].outcome.saved
        assert.equal(fromWeb.tracking.visibility,'public')
        assert.equal(fromWeb.workState,'details-under-review')
        assert.equal((await send('/api/catalog/games/'+fromWeb.mediaId,null)).title.userPreferred,'Manual Addition')
        assert.equal((await write(a.website,manual)).results[0].outcome.saved.trackingId,fromWeb.trackingId)
        const before=(await write(a.desktop,game('d','Clear Skies'))).results[0].outcome.saved
        const entity=await Entity.create({title:'Clear Skies',kind:'GAME',workState:'identified'})
        const ref=await Source.create({entityId:entity.id,source:'VNDB',externalId:'v43120',url:'https://vndb.org/v43120',
            metadata:{title:'Clear Skies'}})
        const attach=complete(before,'VNDB','v43120')
        await write(a.desktop,attach,409)
        await Source.updateOne({_id:ref.id},{$set:{lastSuccessAt:new Date()}})
        await write(b.desktop,attach,409)
        await write(a.desktop,{...attach,patch:{status:'dropped'}},400)
        const another=(await write(b.desktop,{baseRevision:0,media:{id:before.mediaId,kind:'GAME'},patch:{visibility:'public'}})).results[0].outcome.saved
        await write(a.desktop,attach,409)
        const original=await send('/api/library/games/'+before.mediaId,a.website)
        assert.equal(original._id,before.trackingId)
        assert.equal(original.status,'playing')
        assert.equal(original.rating,9)
        assert.equal(original.notes,'owner notes')
        assert.equal(await send('/api/library/games/'+entity.id,a.website),null)
        assert.equal((await send('/api/library/games/'+before.mediaId,b.website))._id,another.trackingId)
        assert.equal((await send('/api/catalog/games/'+before.mediaId,null)).id,before.mediaId)
    })
})
