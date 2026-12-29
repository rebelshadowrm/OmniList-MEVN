const test = require('node:test')
const assert = require('node:assert/strict')
const {randomUUID} = require('node:crypto')
const {withSite,api} = require('./fixtures/recoverySite.cjs')
const {sourceIdentity} = require('../utils/gameInput')
const {rememberGameEvidence} = require('../services/gameCatalog')
const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const Item = require('../models/mediaListItem')
const {GameSourceClaim,Receipt} = require('../models/companion')

const history = api + '/installed-game-enrichments'
const localKey = char => 'desktop-install:'+char.repeat(64)
const body = (...rows) => ({savedWorkRevision:1,existing:'skip',rows})
const create = (char,title,legacy=false) => ({baseRevision:0,media:{kind:'GAME',title,localKey:localKey(char),
    ...(legacy ? {allowPrivatePlaceholder:true} : {allowPublicPlaceholder:true,engine:'Unity'})},
    patch:{visibility:legacy?'private':'public',rating:8,progress:38,status:'playing',notes:'Keep this note',
        installedVersion:{value:'Install 1.2'},lastSavedVersion:{value:'Saved version'}}})
const target = saved => ({trackingId:saved.trackingId,baseRevision:saved.trackingRevision})
const attach = (saved,externalId,installedMatch,provider='F95') => ({...target(saved),patch:{},
    media:{kind:'GAME',completeGamePage:true,externalRefs:[{provider,externalId,domain:'GAME'}],
        ...(installedMatch && {installedMatch})}})
const credit = (item,char,title,developer='Ocean Works') =>
    ({pageId:item.mediaId,localKey:localKey(char),title,developer})
const cache = (id,title,patch={}) => rememberGameEvidence('F95',[{externalId:id,metadata:{title,
    threadId:id,threadUrl:sourceIdentity('F95',id).url,developer:'Ocean Works',description:'A story at sea.',...patch}}])
const read = item => Item.findById(item.trackingId).select('+notes +installedVersion +savedVersion +companion +mediaIdentityId').lean()
const result = value => value.results[0].outcome.saved

test('verified F95 and VNDB imports reuse the same game across spacing variants in either order',async()=>{
    await withSite(async({account,send,restart})=>{
        const a=await account('connector-pair')
        await restart(undefined,false,undefined,undefined,true)
        const add=async(provider,externalId,title,developer='Ocean Works',status='planning')=>{
            if (provider==='F95') await cache(externalId,title,{developer})
            else await rememberGameEvidence('VNDB',[{externalId,metadata:{title,developer}}])
            const row={baseRevision:0,media:{kind:'GAME',title,allowPublicPlaceholder:true,
                externalRefs:[{domain:'GAME',provider,externalId}]},patch:{status,visibility:'public'}}
            return result(await send(api+'/imports',provider==='F95'?a.browser:a.desktop,body(row),200,randomUUID()))
        }
        const first=await add('VNDB','v7001','Ocean 3D 2','Ocean Works','playing')
        await restart('',false,'http://127.0.0.1:1')
        const second=await add('F95','7002','Ocean 3D2')
        assert.equal(second.mediaId,first.mediaId)
        assert.equal(second.trackingId,first.trackingId)
        assert.equal((await read(first)).status,'playing')
        assert.equal(await Source.countDocuments({entityId:first.mediaId}),2)
        const base=await add('F95','7003','Harbor 3D2')
        await restart(undefined,false,undefined,undefined,true)
        assert.notEqual((await add('VNDB','v7004','Harbor 3D 3')).mediaId,base.mediaId)
        assert.notEqual((await add('VNDB','v7005','Harbor 3D 2','Another Creator')).mediaId,base.mediaId)
        const same=await add('VNDB','v7006','Harbor 3D 2')
        assert.equal(same.mediaId,base.mediaId)
        assert.equal(same.trackingId,base.trackingId)
        assert.equal(await Item.countDocuments({user:a.owner}),4)
    })
})

test('browser searches existing shared pages across users before creating a Plan to Play entry',async()=>{
    await withSite(async({account,send,restart})=>{
        const a=await account('catalog-owner'),b=await account('catalog-browser')
        await restart('',false,'http://127.0.0.1:1')
        const page=create('a','Far Harbor')
        page.media.developer='Ocean Works'
        const first=result(await send(api+'/imports',a.desktop,body(page),200,randomUUID()))
        await cache('80914','Far Harbor')
        const row={baseRevision:0,media:{kind:'GAME',title:'F95 thread 80914',allowPublicPlaceholder:true,
            externalRefs:[{domain:'GAME',provider:'F95',externalId:'80914'}]},patch:{status:'planning'},
            returnLinks:['https://f95zone.to/threads/far-harbor-v2.80914/']}
        const saved=result(await send(api+'/imports',b.browser,body(row),200,randomUUID()))
        assert.equal(saved.mediaId,first.mediaId)
        assert.notEqual(saved.trackingId,first.trackingId)
        assert.equal(saved.tracking.status,'planning')
        assert.equal(saved.tracking.visibility,'public')
        assert.equal((await read(first)).status,'playing')
        assert.equal((await read(first)).companion?.gameLinks,undefined)
        const again=result(await send(api+'/imports',b.browser,body(row),200,randomUUID()))
        assert.equal(again.trackingId,saved.trackingId)
        assert.equal(await Source.countDocuments({entityId:first.mediaId,source:'F95'}),1)
        const c=await account('catalog-played')
        const evidence={revision:1,capturedAt:new Date().toISOString(),complete:false,records:[{
            externalId:'80914',installed:true,played:true,ambiguous:false,saveOnly:false,
            playedStatus:'completed',playedVersion:'1.2'}]}
        await send(api+'/desktop-inventory',c.desktop,evidence,200,undefined,'PUT')
        const played=result(await send(api+'/imports',c.browser,body(row),200,randomUUID()))
        assert.equal(played.mediaId,first.mediaId)
        assert.equal(played.tracking.status,'completed')
        assert.equal(played.tracking.lastPlayedVersion.value,'1.2')
    })
})

test('planning and Desktop intake converge in both orders without resetting play state',async()=>{
    await withSite(async({account,send,restart})=>{
        const a=await account('opposite-game')
        await restart('',false,'http://127.0.0.1:1')
        const write=(client,row,status=200)=>send(api+'/imports',client,body(row),status,randomUUID())
        const plan=id=>({baseRevision:0,media:{kind:'GAME',title:'F95 thread '+id,allowPublicPlaceholder:true,
            externalRefs:[{domain:'GAME',provider:'F95',externalId:id}]},patch:{status:'planning',visibility:'public'}})
        const install=(key,title)=>{const row=create(key,title);row.media.developer='Ocean Works';return row}
        await cache('80801','Blue Harbor')
        const first=result(await write(a.desktop,install('a','Blue Harbor')))
        const linked=result(await write(a.browser,plan('80801')))
        assert.equal(linked.mediaId,first.mediaId)
        assert.equal(linked.trackingId,first.trackingId)
        assert.equal(linked.providerRefs[0].externalId,'80801')
        assert.equal((await read(first)).rating,8)
        assert.equal((await read(first)).status,'playing')
        const link='https://f95zone.to/threads/blue-harbor.80801/page-5#post-79'
        const captured={confirmed:true,content:{format:'omnilist.game-discovery',version:1,
            exportedAt:new Date().toISOString(),records:[{id:randomUUID(),title:'Browser label',aliases:[],
                discoveredAt:new Date().toISOString(),sources:[{provider:'F95',externalId:'80801'}]}]},
            details:[{externalId:'80801',links:[link]}]}
        const capture=()=>send(api+'/game-interests',a.browser,captured,200,randomUUID())
        for (const {rows:[page]} of [await capture(),await capture(),await send(api+'/game-interests?thread=80801',a.browser)]) {
            assert.equal(page.trackingId,first.trackingId)
            assert.equal(page.mediaId,first.mediaId)
            assert.equal(page.tracking.status,'playing')
            assert.equal(page.tracking.rating,8)
            assert.deepEqual(page.details.links,[link])
        }
        assert.equal(await require('../models/discovery').Observation.countDocuments({user:a.owner,threadId:'80801'}),0)
        assert.deepEqual((await read(first)).companion.gameLinks['80801'],[link])
        assert.equal(result(await write(a.browser,plan('80801'))).trackingId,first.trackingId)
        await cache('80802','Sunrise')
        const second=result(await write(a.browser,plan('80802')))
        assert.equal(result(await write(a.desktop,install('b','Sunrise'))).mediaId,second.mediaId)
        await write(a.desktop,create('c','Cloud Nine'))
        await cache('80803','Cloud Nine')
        await write(a.browser,plan('80803'),409)
        assert.equal(await Item.countDocuments({user:a.owner}),3)
        const local=result(await write(a.desktop,install('d','West Wind')))
        const identity=sourceIdentity('F95','80804')
        const archived=await require('../services/gameCatalog').materializeSource(identity,{metadata:{
            title:'West Wind',developer:'Ocean Works',threadId:'80804',threadUrl:identity.url}},undefined)
        const joined=result(await write(a.browser,plan('80804')))
        assert.equal(joined.mediaId,String(archived))
        assert.equal(joined.trackingId,local.trackingId)
        assert.equal((await read(local)).rating,8)
        assert.equal((await read(local)).status,'playing')
        assert.equal(await Item.countDocuments({user:a.owner}),4)
    })
})

test('a confirmed VNDB ID can identify a launcher only with fresh matching provider credit',async()=>{
    await withSite(async({account,send,restart})=>{
        await restart(undefined,false,undefined,undefined,true)
        const a=await account('picked-vndb-id')
        const write=(row,status=200)=>send(api+'/imports',a.desktop,body(row),status,randomUUID())
        const intake=create('a','Launcher_03')
        intake.media.developer='Engine Company'
        const page=result(await write(intake))
        const id='v50708',title='Ocean Walk'
        const proof={...credit(page,'a',title),ownerChoice:true,selectedVndb:id}
        const pick=extra=>attach(page,id,{...proof,...extra},'VNDB')
        await write(pick(),409)
        await rememberGameEvidence('VNDB',[{...sourceIdentity('VNDB',id),
            metadata:{title,developer:'Ocean Works',description:'A story at sea.'}}])
        await write(pick({selectedVndb:'v50709'}),400)
        await write(pick({selectedVndb:undefined}),409)
        await write(pick({developer:'Other'}),409)
        const saved=result(await write(pick()))
        assert.equal(saved.mediaId,page.mediaId)
        assert.equal(saved.trackingId,page.trackingId)
        assert.equal(saved.workState,'identified')
    })
})

test('a reviewed F95 listing fills an enrolled placeholder even with an internal launcher name',async()=>{
    await withSite(async({account,send,restart})=>{
        await restart(undefined,false,'http://127.0.0.1:1')
        const a=await account('picked-thread')
        const write=(row,status=200,key=randomUUID())=>send(api+'/imports',a.desktop,body(row),status,key)
        const page=result(await write(create('a','Project_02-Week1')))
        const id='91940', title='Ocean Walk'
        await cache(id,title)
        const proof=credit(page,'a',title)
        const pick=extra=>attach(page,id,{...proof,selectedThread:id,...extra})
        await write(attach(page,id,proof),409)
        await write(pick({selectedThread:'91941'}),400)
        await write(pick({projectAlias:true}),400)
        await write(pick({localKey:localKey('b')}),409)
        await write(pick({developer:'Unrelated Studio'}),409)
        await write(pick({title:'Ocean Walk 2'}),409)
        await send(api+'/imports',a.browser,body(pick()),403,randomUUID())
        const receipt=randomUUID()
        const updated=result(await write(pick(),200,receipt))
        assert.equal(updated.mediaId,page.mediaId)
        assert.equal(updated.trackingId,page.trackingId)
        assert.equal(updated.workState,'identified')
        assert.equal(updated.tracking.rating,8)
        const undo=await send(history+'/undo',a.desktop,{receipt,...target(updated)},200,randomUUID())
        assert.equal(undo.results[0].saved.mediaId,page.mediaId)
        assert.equal(await Source.countDocuments({entityId:page.mediaId}),0)
    })
})

test('a public placeholder retry cannot reassign a Desktop page by combining intake and another identity',async()=>{
    await withSite(async({account,send,restart})=>{
        await restart(undefined,false,'http://127.0.0.1:1')
        const a=await account('mixed-intake')
        const write=(row,status=200)=>send(api+'/imports',a.desktop,body(row),status,randomUUID())
        const first=result(await write(create('1','Harbor')))
        const other=await Entity.create({kind:'GAME',title:'Harbor',workState:'identified'})
        const source=sourceIdentity('F95','95330')
        await Source.create({...source,entityId:other._id,lastSuccessAt:new Date(),
            metadata:{title:'Harbor',threadId:source.externalId,threadUrl:source.url}})
        const before=await read(first)
        for (const identity of [{id:String(other._id)},{externalRefs:[{domain:'GAME',provider:'F95',externalId:source.externalId}]}]) {
            const mixed={kind:'GAME',title:'Harbor',allowPublicPlaceholder:true,localKey:localKey('1'),...identity}
            await write({baseRevision:0,media:mixed,patch:{}},400)
            await write({...target(first),media:mixed,patch:{rating:0}},400)
        }
        assert.deepEqual(await read(first),before)
        assert.equal((await write(create('1','Harbor'))).results[0].state,'skipped')
        assert.equal(await Item.countDocuments({user:a.owner}),1)
        assert.equal((await Entity.findById(first.mediaId).lean()).mergedInto,undefined)
    })
})

test('Website saves, another list owner and concurrent source edits fence an enrolled game',async()=>{
    await withSite(async({account,send,restart,getOrigin})=>{
        await restart(undefined,false,'http://127.0.0.1:1')
        const a=await account('enrolled-member'),b=await account('enrolled-follower')
        const write=(row,status=200)=>send(api+'/imports',a.desktop,body(row),status,randomUUID())
        const {requireGame,writeEnrolledGame} = require('../services/gameCatalog')
        const page=result(await write(create('3','River Path')))
        const url='/api/library/games/'+page.mediaId
        const current=async()=>{
            const changes=(await send(api+'/sync',a.desktop)).changes
            return changes.find(c=>c.id===page.trackingId)
        }
        const edit=(who,patch)=>send(url,who.website,patch,200,randomUUID(),'PUT')
        const edited=await edit(a,{rating:9})
        assert.equal(edited.rating,9)
        assert.equal(edited.notes,'Keep this note')
        const updated=await current()
        assert.equal(updated.value.rating,9)
        const proof=credit(page,'3','River Path')
        await cache('95702','River Path')
        await write(attach(page,'95702',proof),409)
        const fresh=attach({...page,trackingRevision:updated.revision},'95702',proof)
        const game=await requireGame(page.mediaId,{includeIntake:true})
        assert.ok(game.workIntakeKey)
        const before=await read(page)
        const theirs=await edit(b,{rating:5})
        assert.equal(theirs.rating,5)
        await write(fresh,409)
        assert.deepEqual(await read(page),before)
        const remove=await fetch(getOrigin()+url,{method:'DELETE',headers:{Authorization:'Bearer '+b.website}})
        assert.equal(remove.status,204)
        assert.equal(await Item.countDocuments({catalogEntityId:page.mediaId}),1)
        const accepted=result(await write(fresh))
        assert.equal(accepted.tracking.rating,9)
        assert.equal(accepted.mediaId,page.mediaId)
        let entered=false
        await assert.rejects(writeEnrolledGame(game,async()=>{entered=true}),{code:'concurrent_change'})
        assert.equal(entered,false)
        assert.deepEqual(await read(page),before)
        assert.equal(await Source.countDocuments({entityId:page.mediaId}),1)
    })
})

test('publisher prefix on an exact engine acronym never admits another credit, sequel or missing proof',async()=>{
    await withSite(async({account,send,restart})=>{
        await restart(undefined,false,'http://127.0.0.1:1')
        const a=await account('short-code')
        const save=(row,status=200)=>send(api+'/imports',a.desktop,body(row),status,randomUUID())
        const original=create('6','MMAS')
        original.media.developer='Firefly'
        const page=result(await save(original))
        for(const [id,title,developer] of [
            ['93510','Meet Me At Sunset','OtherFirefly'],
            ['93511','Meet Me At Sunset II','TeamFirefly'],
            ['93512','Meet Me At Sunrise','TeamFireflies']]) {
            await cache(id,title,{developer})
            await save(attach(page,id,credit(page,'6',title,developer)),409)
        }
        const title='Meet Me At Sunset'
        await cache('93513',title,{developer:'TeamFirefly'})
        await save(attach(page,'93513'),409)
        const filled=result(await save(attach(page,'93513',credit(page,'6',title,'TeamFirefly'))))
        assert.equal(filled.mediaId,page.mediaId)
        const details=await send(api+'/catalog/public/'+page.mediaId,null)
        assert.equal(details.title,title)
        assert.equal(details.developer,'TeamFirefly')
        assert.equal(await Source.countDocuments({}),1)
    })
})

test('a repeated decimal package name requires separate project evidence and preserves the original title',async()=>{
    await withSite(async({account,send,restart})=>{
        await restart(undefined,false,'http://127.0.0.1:1')
        const a=await account('decimal-name')
        const save=(row,status=200)=>send(api+'/imports',a.desktop,body(row),status,randomUUID())
        const title='Garden Lanterns'
        await cache('93313',title,{currentVersion:'v1.3'})
        const match=(page,char)=>attach(page,'93313',{...credit(page,char,title),projectAlias:true})
        for(const [k,name] of [['1','Garden Lanterns 81'],['2','Garden Lanterns 2 .81'],
            ['3','Garden Lanterns Epilogue .81'],['4','Garden Lanterns .81b'],['5','Garden Lanterns .8']]) {
            const page=result(await save(create(k,name)))
            await save(match(page,k),409)
        }
        const original=result(await save(create('6',title+' .81')))
        await save(attach(original,'93313',credit(original,'6',title)),409)
        const page=result(await save(match(original,'6')))
        assert.equal(page.mediaId,original.mediaId)
        assert.equal(page.trackingId,original.trackingId)
        const updated=await send(api+'/catalog/public/'+page.mediaId,null)
        assert.equal(updated.title,title)
        assert.ok(updated.aliases.some(a=>a.title===title+' .81'))
    })
})

test('only an entire trailing by-credit corroborated by the provider and package can resolve a title',async()=>{
    await withSite(async({account,send,restart})=>{
        await restart(undefined,false,'http://127.0.0.1:1')
        const a=await account('credit-holder')
        const save=(row,status=200)=>send(api+'/imports',a.desktop,body(row),status,randomUUID())
        const title='Harbor by Day'
        await cache('93312',title)
        const match=(page,char)=>attach(page,'93312',credit(page,char,title))
        for (const [k,name] of [['1','Harbor by Day by Ocean'],['2','Harbor by Day II by Ocean Works'],
            ['3','Harbor by Day by Ocean Works Deluxe'],['4','Harbor by Day by Somebody Else']]) {
            const page=result(await save(create(k,name)))
            await save(match(page,k),409)
        }
        const original=result(await save(create('5','Harbor by Day by OCEAN WORKS')))
        await save(attach(original,'93312'),409)
        await save(attach(original,'93312',credit(original,'5',title,'Ocean Works Games')),409)
        const page=result(await save(match(original,'5')))
        assert.equal(page.mediaId,original.mediaId)
        assert.equal(page.trackingId,original.trackingId)
        assert.equal((await send(api+'/catalog/public/'+page.mediaId,null)).title,title)
        assert.equal(await Source.countDocuments({}),1)
    })
})

test('attach an independently checked package in place, retain private tracking, reopen and restore only that source',async()=>{
    await withSite(async({account,send,restart})=>{
        const boot = () => restart(undefined,false,'http://127.0.0.1:1')
        await boot()
        const a=await account('in-place-member'),b=await account('in-place-other')
        const write=(row,status=200,key=randomUUID(),who=a.desktop)=>send(api+'/imports',who,body(row),status,key)
        const old=result(await write(create('1','HBD-a',true)))
        const promoted=result(await write({...target(old),media:{id:old.mediaId,kind:'GAME',engine:'Unity'},patch:{visibility:'public'}}))
        assert.equal(promoted.mediaId,old.mediaId)
        assert.equal(promoted.mediaRevision,2)
        const before=await read(promoted)
        const title='Harbor by Day'
        const match=credit(promoted,'1',title)
        const entry=attach(promoted,'92531',match)
        const key=randomUUID()
        await write(entry,409)
        await cache('92531',title)
        await write(entry,403,randomUUID(),a.website)
        await write(entry,403,randomUUID(),a.browser)
        await write(entry,409,randomUUID(),b.desktop)
        await write({...entry,patch:{progress:0}},400)
        await write({...entry,history:[]},400)
        await write(attach(promoted,'92531',{...match,location:'private'}),400)
        await write(attach(promoted,'92531',{...match,developer:'Unrelated'}),409)
        await write(attach(promoted,'92531',{...match,localKey:localKey('2')}),409)
        await write(attach(promoted,'92531',{...match,pageId:b.owner}),409)
        await write(attach(promoted,'92531'),409)
        assert.equal(await Source.countDocuments({}),0)
        const written=await write(entry,200,key)
        const updated=result(written)
        assert.equal(updated.mediaId,old.mediaId)
        assert.equal(updated.trackingId,old.trackingId)
        assert.ok(updated.trackingRevision > promoted.trackingRevision)
        assert.equal(updated.workState,'identified')
        assert.equal(updated.tracking.rating,8)
        assert.equal(updated.tracking.notes,'Keep this note')
        assert.deepEqual(await read(promoted),before)
        assert.equal(await Entity.countDocuments({}),1)
        assert.equal(await Entity.countDocuments({mergedInto:{$ne:null}}),0)
        assert.equal(await Source.countDocuments({entityId:old.mediaId}),1)
        const publicPage=await send(api+'/catalog/public/'+old.mediaId,null)
        assert.equal(publicPage.title,title)
        assert.ok(publicPage.aliases.some(a=>a.title==='HBD-a'))
        assert.equal(publicPage.workState,'identified')
        assert.doesNotMatch(JSON.stringify(publicPage),/desktop-install|gameIntake|OceanAccess|Saved version|92531\//)
        const sync=await send(api+'/sync?savedWorkRevision=1&gameLinks=1',a.desktop)
        assert.deepEqual(sync.gameLinks.byMedia[old.mediaId],['F95'])
        await boot()
        assert.deepEqual(await write(entry,200,key),written)
        await write(entry,409)
        const unchanged=result(await write(create('1','HBD-a')))
        assert.equal(unchanged.mediaId,old.mediaId)
        assert.equal(unchanged.trackingRevision,updated.trackingRevision)
        assert.equal(unchanged.trackingId,old.trackingId)
        await send(history,a.website,undefined,403)
        assert.equal((await send(history,b.desktop)).entries.length,0)
        const recent=await send(history,a.desktop)
        assert.equal(recent.entries.length,1)
        assert.equal(recent.entries[0].receipt,key)
        assert.doesNotMatch(JSON.stringify(recent),/desktop-install|before|after|notes|packageCover|localKey/)
        const input={receipt:key,...target(updated)}
        const undo=(payload=input,status=200,requestKey=randomUUID(),who=a.desktop)=>
            send(history+'/undo',who,payload,status,requestKey)
        await undo(input,403,randomUUID(),a.browser)
        await undo(input,409,randomUUID(),b.desktop)
        await undo({...input,baseRevision:promoted.trackingRevision},409)
        // Poll timing and a transient connector error do not represent edits.
        await Source.updateOne({externalId:'92531'},{$set:{lastAttemptAt:new Date(),error:{code:'temporary'}}})
        const one=api+'/game-interests?thread=92531'
        const card=await send(one,a.desktop)
        assert.equal(card.thread,'92531')
        assert.equal(card.rows[0].mediaId,old.mediaId)
        assert.equal(card.rows[0].trackingId,old.trackingId)
        assert.deepEqual((await send(one,b.desktop)).rows,[])
        await send(one+'&thread=92532',a.desktop,undefined,400)
        await send(one+'&after='+old.trackingId,a.desktop,undefined,400)
        const undoKey=randomUUID()
        const restored=await undo(input,200,undoKey)
        const missing=await send(one,a.desktop)
        assert.equal(missing.thread,'92531')
        assert.equal(missing.next,null)
        assert.deepEqual(missing.rows,[])
        assert.deepEqual(await undo(input,200,undoKey),restored)
        await undo(input,409)
        assert.equal((await send(history,a.desktop)).entries.length,0)
        const final=restored.results[0].saved
        assert.equal(final.mediaId,old.mediaId)
        assert.equal(final.trackingId,old.trackingId)
        assert.equal(final.workState,'details-under-review')
        assert.equal(final.providerRefs.length,0)
        assert.equal(await Source.countDocuments({}),0)
        assert.equal(await GameSourceClaim.countDocuments({}),0)
        assert.equal(await Entity.countDocuments({}),1)
        assert.equal((await send(api+'/catalog/public/'+old.mediaId,null)).title,'HBD-a')
        assert.deepEqual(await read(promoted),before)
        await write(attach(final,'92531',match),409)
        assert.equal(await Source.countDocuments({}),0)
        await cache('92711',title)
        const corrected=result(await write(attach(final,'92711',match)))
        assert.equal(corrected.mediaId,old.mediaId)
        assert.equal(corrected.providerRefs[0].externalId,'92711')
    })
})


test('incomplete source stays linked, duplicate ownership and sequels are held, undo will not clobber later edits',async()=>{
    await withSite(async({account,send,restart})=>{
        await restart(undefined,false,'http://127.0.0.1:1')
        const a=await account('in-place-owner')
        const write=(payload,status=200,key=randomUUID())=>send(api+'/imports',a.desktop,payload,status,key)
        const created=await write(body(create('1','Autumn Lake'),create('2','Autumn Lake 2'),
            create('3','Autumn Lake'),create('4','Late Night'),create('5','Late Night Epilogue')))
        const [first,sequel,duplicate,other,epilogue]=created.results.map(r=>r.outcome.saved)
        await cache('91231','Autumn Lake',{description:''})
        await cache('91232','Late Night')
        // A provider ID alone on an older client cannot prove which installation belongs here.
        await write(body(attach(first,'91231')),409)
        const proven=attach(first,'91231',credit(first,'1','Autumn Lake'))
        const pair=body(proven,attach(other,'91232',credit(other,'4','Late Night')))
        await write(body(attach(other,'91231',{...credit(other,'4','Autumn Lake'),projectAlias:true})),409)
        await write(body(attach(sequel,'91231',credit(sequel,'2','Autumn Lake'))),409)
        await write(body(attach(epilogue,'91232',credit(epilogue,'5','Late Night'))),409)
        await write(body(proven,attach(duplicate,'91231',credit(duplicate,'3','Autumn Lake'))),409)
        assert.equal(await Source.countDocuments({}),0)
        const k=randomUUID()
        const [answer,replayed]=await Promise.all([write(pair,200,k),write(pair,200,k)])
        assert.deepEqual(answer,replayed)
        const [minimal,full]=answer.results.map(r=>r.outcome.saved)
        assert.equal(minimal.workState,'details-under-review')
        assert.equal(full.workState,'identified')
        assert.equal(minimal.providerRefs[0].externalId,'91231')
        assert.equal((await send(api+'/catalog/public/'+first.mediaId,null)).workState,'details-under-review')
        const sync=await send(api+'/sync?savedWorkRevision=1&gameLinks=1',a.desktop)
        assert.deepEqual(sync.gameLinks.byMedia[first.mediaId],['F95'])
        assert.deepEqual(sync.gameLinks.byMedia[other.mediaId],['F95'])
        assert.equal((await send(history,a.desktop)).entries.length,2)
        await write(body(attach(duplicate,'91231',credit(duplicate,'3','Autumn Lake'))),409)
        const originalItem=await read(minimal)
        await Entity.updateOne({_id:first.mediaId},{$set:{'overrides.title':'Editorial title'},$inc:{identityRevision:1}})
        await send(history+'/undo',a.desktop,{receipt:k,...target(minimal)},409)
        assert.equal((await Entity.findById(first.mediaId).lean()).overrides.title,'Editorial title')
        assert.deepEqual(await read(minimal),originalItem)
        await Source.updateOne({externalId:'91232'},{$set:{'metadata.description':'Corrected by a maintainer.'}})
        await send(history+'/undo',a.desktop,{receipt:k,...target(full)},409)
        assert.equal(await Source.countDocuments({}),2)
        assert.equal(await Receipt.countDocuments({owner:a.owner,key:k}),1)
        assert.equal(await Entity.countDocuments({mergedInto:{$ne:null}}),0)
        assert.equal(await Entity.countDocuments({}),5)
    })
})

test('an exact VNDB discovery fills the enrolled public page and a manual title is never implicitly reset',async()=>{
    await withSite(async({account,send,restart})=>{
        await restart(undefined,false,undefined,undefined,true)
        const a=await account('in-place-vndb')
        const write=(input,status=200,key=randomUUID())=>send(api+'/imports',a.desktop,body(input),status,key)
        const title='Cold Shore'
        const first=result(await write(create('a',title)))
        const second=result(await write(create('b','Calm Shore')))
        await Entity.updateOne({_id:second.mediaId},{$set:{'overrides.title':'Calm Shore'},$inc:{identityRevision:1}})
        const sync=await send(api+'/sync',a.desktop)
        const latest=sync.changes.find(row=>row.id===second.trackingId)
        await rememberGameEvidence('VNDB',[
            {externalId:'v50815',metadata:{title,developer:'Waves',description:'A cold day.',aliases:['The Cold Shore']}},
            {externalId:'v50816',metadata:{title:'Calm Shore',description:'A quiet day.'}},
        ])
        await write(attach({...second,trackingRevision:latest.revision},'v50816',undefined,'VNDB'),409)
        await write(attach(first,'v50815',undefined,'VNDB'),409)
        const choose={...credit(first,'a',title,'Waves'),ownerChoice:true}
        const pick=proof=>attach(first,'v50815',proof,'VNDB')
        await write(pick(choose),409)
        const Cache=require('mongoose').model('GameSearchCache')
        const snapshot=async (title,externalId,developer,expiresAt=new Date(Date.now()+60_000))=>{
            const result={more:false,results:[{externalId,metadata:{title,developer}}]}
            await Cache.updateOne({_id:title.toLowerCase()+':1'},{$set:{result,expiresAt}},{upsert:true})
        }
        await snapshot('Calm Shore','v50816','Waves')
        await rememberGameEvidence('VNDB',[{externalId:'v50816',metadata:{title:'Calm Shore',developer:'Waves'}}])
        await write(attach({...second,trackingRevision:latest.revision},'v50816',
            {...credit(second,'b','Calm Shore','Waves'),ownerChoice:true},'VNDB'),409)
        await snapshot(title,'v50815','Waves',new Date(0))
        await write(pick(choose),409)
        await snapshot(title,'v50815','Wrong credit')
        await write(pick(choose),409)
        await snapshot(title,'v50816','Waves')
        await write(pick(choose),409)
        await snapshot(title,'v50815','Waves')
        await write(pick({...choose,localKey:localKey('b')}),409)
        await write(pick({...choose,developer:'Wrong credit'}),409)
        await write(pick({...choose,ownerChoice:false}),400)
        await write(pick({...choose,projectAlias:true}),400)
        await write(pick({...choose,ownerChoice:undefined}),400)
        await write(attach(first,'94200',choose),400)
        await send(api+'/imports',a.browser,body(pick(choose)),403,randomUUID())
        const key=randomUUID()
        const linked=result(await write(pick(choose),200,key))
        assert.equal(linked.mediaId,first.mediaId)
        assert.equal(linked.trackingId,first.trackingId)
        assert.equal(linked.workState,'identified')
        const detail=await send(api+'/catalog/public/'+first.mediaId,null)
        assert.ok(detail.aliases.some(a=>a.title==='The Cold Shore'))
        assert.equal(detail.externalRefs[0].externalId,'v50815')
        assert.equal(detail.developer,'Waves')
        assert.equal(await Source.countDocuments({}),1)
        const saved=(await send(history+'/undo',a.desktop,{receipt:key,...target(linked)},200,randomUUID())).results[0].saved
        assert.equal(saved.mediaId,first.mediaId)
        assert.equal(saved.trackingId,first.trackingId)
        assert.equal(saved.tracking.rating,8)
        const after=await Entity.findById(first.mediaId).select('+vndbLookup').lean()
        assert.equal(after.vndbLookup?.state,'review')
        assert.equal(after.vndbLookup?.nextAt,undefined)
        await write(attach(saved,'v50815',choose,'VNDB'),409)
        assert.equal(await Source.countDocuments({}),0)
    })
})

test('a Unity project requires a separately verified full F95 title and the complete enrolled publisher',async()=>{
    await withSite(async({account,send,restart})=>{
        await restart(undefined,false,'http://127.0.0.1:1')
        const a=await account('unity-project')
        const save=(row,status=200,key=randomUUID())=>send(api+'/imports',a.desktop,body(row),status,key)
        const title='Lantern Harbor Stories',developer='Garden Shore Games'
        const original=result(await save(create('1','Lantern',true)))
        const page=result(await save({...target(original),media:{id:original.mediaId,kind:'GAME',
            developer:'GardenShoreGames',engine:'Unity'},patch:{visibility:'public'}}))
        const before=await read(page)
        const proof={...credit(page,'1',title,developer),projectAlias:true}
        const id='93600'
        await cache(id,title,{developer})
        for(const change of [{projectAlias:undefined},{developer:'GardenShoreGames'},{title:'Lantern Harbor: Stories'},
            {developer:'Garden Shore'},{title:title.toLowerCase()},{localKey:localKey('2')},{pageId:a.owner}]) {
            await save(attach(page,id,{...proof,...change}),409)
        }
        let n=93601
        for(const [label,author=developer] of [
            ['Lantern Harbor'],['Lanterns Harbor Stories'],['Other Lantern Harbor Stories'],['Lantern Harbor Stories 2'],
            ['Lantern Harbor Stories iii'],['Lantern Harbor Stories Deluxe'],['Lantern Harbor Stories Chapter Two'],
            ['Lantern Harbor Stories Epilogue'],['Lantern Harbor Stories Remastered'],['Lantern Harbor: Stories'],
            [title,'Garden-Shore Games'],[title,'Garden Shore'],[title,'Another Garden Shore Games']]) {
            const other=String(n++)
            await cache(other,label,{developer:author})
            await save(attach(page,other,{...proof,title:label,developer:author}),409)
        }
        for(const [char,engine,author] of [['2','Godot','GardenShoreGames'],['3',undefined,'GardenShoreGames'],
            ['4','Unity',undefined],['5','Unity','GardenShore']]) {
            const row=create(char,'Lantern')
            Object.assign(row.media,{engine,developer:author})
            const other=result(await save(row))
            await save(attach(other,id,{...credit(other,char,title,developer),projectAlias:true}),409)
        }
        for(const [char,short,full,publisher] of [
            ['6','Pines','Pines Harbor Stories',developer],
            ['7','Project','Project Harbor Stories',developer],
            ['8','Lantern',title,'Default Company'],
            ['9','Lantern',title,'Leaf Art'],
        ]) {
            const row=create(char,short)
            row.media.developer=publisher.replaceAll(' ','')
            const item=result(await save(row))
            const other=String(n++)
            await cache(other,full,{developer:publisher})
            await save(attach(item,other,{...credit(item,char,full,publisher),projectAlias:true}),409)
        }
        assert.equal(await Source.countDocuments({}),0)
        const receipt=randomUUID()
        const promoted=result(await save(attach(page,id,proof),200,receipt))
        assert.equal(promoted.mediaId,page.mediaId)
        assert.equal(promoted.trackingId,page.trackingId)
        assert.deepEqual(await read(page),before)
        const updated=await send(api+'/catalog/public/'+page.mediaId,null)
        assert.equal(updated.title,title)
        assert.equal(updated.developer,developer)
        assert.ok(updated.aliases.some(a=>a.title==='Lantern'))
        await send(history+'/undo',a.desktop,{receipt,...target(promoted)},200,randomUUID())
        const restored=await send(api+'/catalog/public/'+page.mediaId,null)
        assert.equal(restored.title,'Lantern')
        assert.equal(restored.developer,'GardenShoreGames')
        assert.deepEqual(await read(page),before)
        assert.equal(await Source.countDocuments({}),0)
    })
})

test('a confirmed Ren’Py package can restore a possessive character name only with a verified source',async()=>{
    await withSite(async({account,send,restart})=>{
        await restart(undefined,false,'http://127.0.0.1:1')
        const a=await account('declared-name')
        const save=(row,status=200,key=randomUUID())=>send(api+'/imports',a.desktop,body(row),status,key)
        const title="Mira O'Lake's Silent Harbor",developer='Green Studio',short='Silent Harbor'
        const original=result(await save(create('1',short,true)))
        const page=result(await save({...target(original),media:{id:original.mediaId,kind:'GAME',
            engine:"Ren'Py"},patch:{visibility:'public'}}))
        const before=await read(page)
        const id='93700'
        const proof={...credit(page,'1',title,developer),projectAlias:true}
        // A client-supplied title and flag cannot substitute for provider verification.
        await save(attach(page,id,proof),409)
        await cache(id,title,{developer})
        for(const change of [{projectAlias:undefined},{developer:'Green'},{developer:'GreenStudio'},
            {developer:'Green studio'},{title:"Mira OLake's Silent Harbor"},{title:"Mira O'Lake’s Silent Harbor"},
            {title:short},{localKey:localKey('2')},{pageId:a.owner}]) {
            await save(attach(page,id,{...proof,...change}),409)
        }
        let n=93701
        for(const [label,author=developer] of [
            ["Mira's Silent Harbor"],["Mira Lake Silent Harbor"],["Mira Lakes Silent Harbor"],
            ["Mira Lake’s Silent Harbor"],["Mira O'Lake's silent Harbor"],["Mira O'Lake's Quiet Harbor"],
            ["Mira Lake's Silent Harbor Deluxe"],["Mira Lake's Silent Harbor 2"],
            ["Mira Stardust Lake's Silent Harbor"],["mira Lake's Silent Harbor"],["Mira McLAKE's Silent Harbor"],
            ["Mira Chapter's Silent Harbor"],["Season Two's Silent Harbor"],["The Studio's Silent Harbor"],
            [title,'Unknown'],[title,'Anonymous'],[title,'Uncredited']]) {
            const other=String(n++)
            await cache(other,label,{developer:author})
            await save(attach(page,other,{...proof,title:label,developer:author}),409)
        }
        for(const [char,engine,name,creditName] of [['2','Unity',short],['3',undefined,short],
            ['4',"Ren'Py",short,'Green'],['5',"Ren'Py",'Silent harbor'],['6',"Ren'Py",'Harbor']]) {
            const row=create(char,name)
            Object.assign(row.media,{engine,developer:creditName})
            const item=result(await save(row))
            await save(attach(item,id,{...credit(item,char,title,developer),projectAlias:true}),409)
        }
        assert.equal(await Source.countDocuments({}),0)
        const receipt=randomUUID()
        const promoted=result(await save(attach(page,id,proof),200,receipt))
        assert.equal(promoted.mediaId,page.mediaId)
        assert.equal(promoted.trackingId,page.trackingId)
        assert.deepEqual(await read(page),before)
        const updated=await send(api+'/catalog/public/'+page.mediaId,null)
        assert.equal(updated.title,title)
        assert.equal(updated.developer,developer)
        assert.ok(updated.aliases.some(a=>a.title===short))
        assert.doesNotMatch(JSON.stringify(updated),/projectAlias|desktop-install|gameIntake/)
        await send(history+'/undo',a.desktop,{receipt,...target(promoted)},200,randomUUID())
        const restored=await send(api+'/catalog/public/'+page.mediaId,null)
        assert.equal(restored.title,short)
        assert.ok(!restored.developer)
        assert.deepEqual(await read(page),before)
        assert.equal(await Source.countDocuments({}),0)
        // A leading article still uses the existing exact title rule, without alias proof.
        const row=create('7','Northern Harbor')
        row.media.engine="Ren'Py"
        const item=result(await save(row))
        const article='The Northern Harbor'
        await cache('93760',article,{developer})
        const filled=result(await save(attach(item,'93760',credit(item,'7',article,developer))))
        assert.equal(filled.mediaId,item.mediaId)
        assert.equal((await send(api+'/catalog/public/'+item.mediaId,null)).title,article)
    })
})


test('only an explicit compatible VNDB pair can combine two verified entries',async()=>{
    await withSite(async({account,send,restart})=>{
        await restart(undefined,false,'http://127.0.0.1:1')
        const a=await account('combine-verified')
        const write=(row,status=200,key=randomUUID())=>send(api+'/imports',a.desktop,body(row),status,key)
        const page=async(provider,id,title,status)=>{
            const identity=sourceIdentity(provider,id)
            const work=await Entity.create({kind:'GAME',title,workState:'identified'})
            await Source.create({...identity,entityId:work._id,lastSuccessAt:new Date(),
                metadata:{title,developer:'Ocean Works',...(provider==='F95' && {threadId:id,threadUrl:identity.url})}})
            return result(await write({baseRevision:0,media:{kind:'GAME',id:String(work._id)},
                patch:{visibility:'public',status,...(status==='playing' && {progress:12})}}))
        }
        const canonical=await page('F95','95812','The Last Harbor','playing')
        const local=await page('VNDB','v50815','TLH (The Last Harbor)','planning')
        const request=attach(local,'95812',credit(local,'a','The Last Harbor'))
        const choice=request.media.canonicalPage={mediaId:canonical.mediaId,trackingId:canonical.trackingId,
            trackingRevision:canonical.trackingRevision,combineParts:true}
        await write(request,409)
        choice.combineVndb='v50816'
        await write(request,409)
        choice.combineVndb='v50815'
        const filter={source:'VNDB',externalId:'v50815'}
        await Source.updateOne(filter,{$set:{'metadata.developer':'Other'}})
        await write(request,409)
        assert.equal(await Item.countDocuments({user:a.owner}),2)
        await Source.updateOne(filter,{$set:{'metadata.developer':'Ocean Works Productions','metadata.title':'The Last Harbor 2'}})
        await write(request,409)
        await Source.updateOne(filter,{$set:{'metadata.title':'TLH (The Last Harbor)'}})
        choice.trackingRevision++
        await write(request,409)
        choice.trackingRevision--
        const key=randomUUID()
        const response=await write(request,200,key)
        assert.deepEqual(await write(request,200,key),response)
        const saved=result(response)
        assert.equal(saved.trackingId,canonical.trackingId)
        assert.equal(saved.tracking.status,'playing')
        assert.equal(saved.tracking.progress,12)
        assert.deepEqual(saved.providerRefs.map(ref=>ref.provider).sort(),['F95','VNDB'])
        assert.equal(String((await Entity.findById(local.mediaId)).mergedInto),canonical.mediaId)
        assert.equal(await Source.countDocuments({entityId:canonical.mediaId}),2)
        assert.equal(await Item.countDocuments({user:a.owner}),1)
    })
})

test('a reviewed F95 ID reuses its verified page and retires only a compatible intake',async()=>{
    await withSite(async({account,send,restart})=>{
        await restart(undefined,false,'http://127.0.0.1:1')
        const a=await account('f95-canonical')
        const write=(row,status=200,key=randomUUID())=>send(api+'/imports',a.desktop,body(row),status,key)
        const identity=sourceIdentity('F95','95812')
        const work=await Entity.create({kind:'GAME',title:'Orchard Story',workState:'details-under-review'})
        await Source.create({...identity,entityId:work._id,lastSuccessAt:new Date(),
            metadata:{title:work.title,threadId:identity.externalId,threadUrl:identity.url,
                developer:'Ocean Works',currentVersion:'Week 3 v3.6.14'}})
        const canonical=result(await write({baseRevision:0,media:{kind:'GAME',id:String(work._id)},patch:{visibility:'public'}}))
        const lookup={threads:[identity.externalId]}
        assert.equal((await send(api+'/game-cleanup-evidence',a.desktop,lookup)).rows[0].state,'tracked')
        assert.equal((await send(api+'/game-cleanup-evidence',a.browser,lookup)).rows[0].state,'unverified')
        const input=create('a','OrchardStory Week 1')
        input.patch={visibility:'public',status:'playing'}
        const local=result(await write(input))
        const request=attach(local,identity.externalId,credit(local,'a',work.title))
        request.media.canonicalPage={mediaId:canonical.mediaId,trackingId:canonical.trackingId,
            trackingRevision:canonical.trackingRevision}
        const stale=structuredClone(request)
        stale.media.canonicalPage.trackingRevision++
        await write(stale,409)
        const key=randomUUID()
        const accepted=await write(request,200,key)
        assert.deepEqual(await write(request,200,key),accepted)
        assert.equal(result(accepted).mediaId,canonical.mediaId)
        assert.equal(result(accepted).trackingId,canonical.trackingId)
        assert.equal(result(accepted).tracking.status,'playing')
        assert.equal(result(accepted).workState,'details-under-review')
        assert.equal(String((await Entity.findById(local.mediaId)).mergedInto),canonical.mediaId)
        assert.equal(await Item.countDocuments({user:a.owner}),1)
        assert.equal(await Item.exists({_id:local.trackingId}),null)
        assert.equal(await Source.countDocuments({source:'F95',externalId:identity.externalId}),1)
        const replay=await send(api+'/sync',a.desktop)
        assert.ok(replay.changes.some(c=>c.id===local.trackingId && c.deleted))
        const edited=result(await write(create('b','Orchard Story Other Install')))
        const protectedRequest=attach(edited,identity.externalId,credit(edited,'b',work.title))
        protectedRequest.media.canonicalPage={...request.media.canonicalPage,trackingRevision:result(accepted).trackingRevision}
        assert.equal((await write(protectedRequest,409)).code,'personal_reconciliation_required')
        assert.equal((await read(edited)).rating,8)
        protectedRequest.media.canonicalPage.combineParts=true
        const combined=result(await write(protectedRequest))
        assert.equal(combined.tracking.rating,8)
        assert.equal(combined.tracking.progress,38)
        assert.equal(combined.tracking.notes,'Keep this note')
        const next=create('c','Orchard Story Week Three')
        next.patch={visibility:'public',status:'playing',gamePart:'Week 3',rating:6,progress:62,lastPlayedVersion:{value:'v1.3'}}
        const nextItem=result(await write(next))
        assert.equal(nextItem.tracking.gamePart,'Week 3')
        const selected=attach(nextItem,identity.externalId,credit(nextItem,'c',work.title))
        selected.media.canonicalPage={...protectedRequest.media.canonicalPage,trackingRevision:combined.trackingRevision}
        const final=result(await write(selected))
        assert.equal(final.tracking.gamePart,'Week 3')
        assert.equal(final.tracking.rating,7)
        assert.equal(final.tracking.progress,62)
        assert.equal(final.tracking.lastPlayedVersion.value,'v1.3')
        assert.ok((await Entity.findById(work._id)).aliases.some(a=>a.title==='Orchard Story Week Three'))
        assert.equal(await Item.countDocuments({user:a.owner}),1)
    })
})
