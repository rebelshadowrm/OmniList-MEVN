const {test}=require('node:test')
const assert=require('node:assert/strict')
const {randomUUID}=require('node:crypto')
const {withSite,api}=require('./fixtures/recoverySite.cjs')
const {validate,seal}=require('../utils/libraryBackup')
const {releases,mergeDetails}=require('../services/privateGameCards')
const {details,readingLink,inventoryRecord}=require('../utils/privateLibraryInput')
const Source=require('../models/entitySource')
const Item=require('../models/mediaListItem')
const {Observation}=require('../models/discovery')
const games=api+'/game-interests',manage=games+'/manage',reading=api+'/reading-links',backup='/api/library-backup'
const externalId='99102',url='https://niche.example.test/works/harbor/chapters/234?page=17#p-2'
const link='https://www.f95zone.ninja/threads/test-v0.3.99102/page-5?view=full#post-789'
const capturedAt='2026-12-01T10:00:00.000Z'
const source={provider:'F95',externalId}
const metadata={title:'Saved game',developer:'Synthetic Studio',tags:['strategy'],aliases:['Harbor'],
    description:'A quiet expedition.',links:[link],version:'0.9',capturedAt}
const data={format:'omnilist.game-discovery',version:1,exportedAt:capturedAt,
    records:[{id:randomUUID(),title:'Synthetic',discoveredAt:capturedAt,aliases:['Test'],sources:[source]}]}
const submit={confirmed:true,archiveById:false,content:data,details:[{externalId,...metadata}]}
const manual={url,title:'Niche reader',tags:['wuxia'],chapter:'234',author:'Test',readAt:capturedAt}

test('exact private URLs stay in their own thread and reject paths, keys, mirrors and inconsistent snapshots',()=>{
    assert.deepEqual(details(metadata,externalId),metadata)
    for(const raw of [link.replace('99102','99103'),link.replace('ninja','ninja.example'),link.replace('view=full','token=abc'),
        link.replace('/page-5','/login'),link.replace('#post-789','#post-8?password=guess')]){
        assert.throws(()=>details({links:[raw]},externalId),{code:'invalid_request'})
    }
    for(const raw of ['file:///C:/Games/archive','https://secret@example.test/3','https://127.0.0.1/read',
        'https://example.test/3?%74oken=secret','https://mega.nz/secret','https://c.localhost/a','https://example.test/d.zip']){
        assert.throws(()=>readingLink({...manual,url:raw}),{code:'invalid_request'})
    }
    for(const title of ['C:\\private\\saves','http://mirror.example.test/','session=private','Bearer abc']) {
        assert.throws(()=>details({title},externalId),{code:'invalid_request'})
    }
    assert.throws(()=>inventoryRecord({source,desktop:{path:'file',installed:true}}))
    assert.throws(()=>inventoryRecord({source,desktop:{installed:true,saveOnly:true}}))
    const stamp=inventoryRecord({source,catalog:{latestVersion:'0.9',checkedAt:'2026-12-01T10:00:00Z',stale:false}})
    assert.equal(stamp.catalog.checkedAt,capturedAt)
    assert.throws(()=>inventoryRecord({source,desktop:{installed:true,version:'1.0',copies:[{available:true,version:'1.1'}]}}))
    const retained=mergeDetails(metadata,{title:'New',capturedAt:new Date(Date.parse(capturedAt)+1).toISOString()})
    assert.equal(retained.description,metadata.description)
    assert.equal(mergeDetails(retained,metadata).title,'New')
    assert.equal(releases({},null,null).hasUpdate,null)
    const catalog={latestVersion:'0.10',checkedAt:new Date().toISOString(),stale:false}
    const release=(desktop,extra={})=>releases({card:{inventory:{desktop,catalog:{...catalog,...extra}}}},null,{installedVersion:{value:'0.9'}})
    assert.equal(release({installed:true,version:'0.9'}).hasUpdate,true)
    assert.equal(release({installed:true,version:'0.10'}).hasUpdate,false)
    assert.equal(release({installed:true,version:'0.9'},{stale:true}).hasUpdate,null)
    assert.equal(release({installed:true}).hasUpdate,null)
    assert.equal(release({installed:false,saveOnly:true}).hasUpdate,null)
    assert.equal(release({installed:true,version:'0.9',channel:'beta'}).hasUpdate,null)
    const desktop={installed:true,version:'0.9'}
    const check=(evidence,extra={})=>releases({card:{inventory:{desktop,...extra},release:evidence,
        capture:{version:'9.0'},checkedAt:catalog.checkedAt}},null,null)
    assert.equal(check().hasUpdate,null)
    assert.equal(check({...catalog,checkedAt:capturedAt}).hasUpdate,null)
    assert.equal(check({...catalog,stale:true}).hasUpdate,null)
    assert.equal(check({...catalog,latestVersion:'0.10 beta'}).hasUpdate,null)
    assert.equal(check(catalog).hasUpdate,true)
    assert.equal(check(catalog,{catalog:{...catalog,latestVersion:'0.8',checkedAt:capturedAt}}).hasUpdate,true)
    assert.equal(check({...catalog,checkedAt:capturedAt},{catalog:{...catalog,latestVersion:'0.9'}}).hasUpdate,false)
})

test('private account games and manual places round trip, hold stale changes and never publish on save',()=>
    withSite(async ({account,send,restart,calls})=>{
        const a=await account('private-origin'),b=await account('private-target')
        const list=async who=>(await send(games,who)).rows
        const change=(action,rows,status=200,who=a.website)=>send(manage,who,{action,rows,confirmed:true},status)
        await send(games,a.browser,{...submit,details:[{externalId:'99103',...metadata}]},400)
        await send(games,a.browser,{...submit,details:[{externalId,description:'https://example.org/dl'}]},400)
        assert.equal((await list(a.website)).length,0)
        const [saved]=(await send(games,a.browser,submit)).rows
        assert.deepEqual((await list(a.desktop))[0],saved)
        assert.deepEqual(saved.details.links,[link])
        assert.equal(saved.state,'watchlist')
        assert.equal(saved.hasUpdate,null)
        assert.equal(saved.trackingId,null)
        const edited={externalId,baseRevision:saved.revision,edits:{title:'My page',description:'My independent text'}}
        await change('edit',[edited],403,a.desktop)
        await change('edit',[edited],409,b.website)
        const [mine]=(await change('edit',[edited])).rows
        assert.equal(mine.details.title,'My page')
        assert.equal(mine.details.developer,metadata.developer)
        assert.equal(mine.id,saved.id)
        const [again]=(await send(games,a.browser,submit)).rows
        assert.equal(again.revision,mine.revision)
        const newGame={externalId:'99104',baseRevision:0,edits:{title:'My page'}}
        await change('save',[newGame,edited],409)
        assert.equal((await list(a.website)).length,1)
        const [second]=(await change('save',[newGame])).rows
        assert.notEqual(second.id,mine.id)
        const evidence={externalId,baseRevision:mine.revision,inventory:{source,capturedAt,
            desktop:{installed:true,version:'0.9',copies:[{version:'0.9',available:true}]}}}
        const [added]=(await change('inventory',[evidence])).rows
        assert.equal(added.installation,'installed')
        assert.equal(added.installedVersion,'0.9')
        assert.equal(added.trackingId,null)
        await change('inventory',[{...evidence,baseRevision:added.revision,inventory:{...evidence.inventory,capturedAt:'2025-01-01T00:00:00.000Z'}}],409)
        const [removed]=(await change('remove',[{externalId,baseRevision:added.revision}])).rows
        assert.equal(removed.state,'ignored')
        assert.equal((await send(games,a.browser,submit)).rows[0].state,'ignored')
        const [restored]=(await change('restore',[{externalId,baseRevision:removed.revision}])).rows
        assert.equal(restored.details.description,'My independent text')
        await send(games+'/enrich',a.website,{externalId:second.externalId,confirmed:true,baseRevision:second.revision},503)
        assert.equal((await list(a.website)).find(row=>row.externalId===second.externalId).details.title,'My page')
        await change('review',[restored,second].map(r=>({externalId:r.externalId,baseRevision:r.revision,decision:'deferred'})))
        assert.equal(await Source.countDocuments(),0)
        assert.equal(await Item.countDocuments(),0)
        assert.equal(await Observation.countDocuments(),2)
        assert.deepEqual(await list(b.website),[])
        await send(reading,a.desktop,undefined,403)
        await send(reading,a.desktop,manual,403)
        const key=randomUUID()
        const entry=await send(reading,a.browser,manual,200,key)
        assert.equal(entry.row.url,url)
        assert.equal(entry.row.revision,1)
        assert.equal(entry.row.readAt,capturedAt)
        assert.deepEqual(await send(reading,a.website,manual),entry)
        await send(reading,a.browser,{...manual,title:'Conflict'},409)
        await send(reading,a.browser,{...manual,title:'Changed',baseRevision:1},200)
        const other=await send(reading,a.browser,{title:'Later place',url:url.replace('234','245')})
        assert.equal(other.row.readAt,undefined)
        assert.notEqual(other.row.id,entry.row.id)
        assert.deepEqual((await send(reading,b.browser)).rows,[])
        await restart()
        assert.deepEqual(await send(reading,a.browser,manual,200,key),entry)
        const fresh=await a.login(),before=await list(fresh)
        assert.ok(before.every(r=>r.review==='deferred'))
        assert.equal(before.find(r=>r.externalId===externalId).details.description,'My independent text')
        const links=(await send(reading,fresh)).rows
        assert.equal(links.length,2)
        assert.equal(links.find(r=>r.url===url).title,'Changed')
        const prefs=games+'/filters'
        const filter={name:'Mid-rated updates',criteria:{min:5,max:7,include:'strategy',exclude:'horror',update:'yes',sort:'oldest'}}
        const save={baseRevision:0,action:'save',filter}
        await send(prefs,a.desktop,save,403)
        await send(prefs,fresh,{...save,filter:{...filter,criteria:{min:8,max:4}}},400)
        assert.deepEqual((await send(prefs,fresh,save)).filters,[filter])
        await send(prefs,fresh,save,409)
        assert.deepEqual((await send(prefs,b.website)).filters,[])
        const document=await send(backup,fresh)
        const library=validate(document)
        assert.equal(library.readingLinks.length,2)
        assert.equal(library.discoveries.find(r=>r.threadId===externalId).card.edits.title,'My page')
        for (const corrupt of [
            v=>v.discoveries.find(r=>r.threadId===externalId).card.capture.links=[link.replace('99102','99888')],
            v=>v.discoveries.find(r=>r.threadId===externalId).card.inventory.desktop.path='unexpected',
            v=>v.readingLinks[0].entry.url='javascript:alert(1)',
            v=>v.readingLinks[1].entry.url=v.readingLinks[0].entry.url,
        ]){
            const value=structuredClone(library)
            corrupt(value)
            assert.throws(()=>validate(seal(value)),{code:'invalid_backup'})
        }
        const preview=await send(backup+'/preview',b.website,{backup:document})
        assert.equal(preview.state,'ready')
        const request={backup:document,checksum:document.checksum,ownerId:b.owner,confirmed:true}
        assert.equal((await send(backup+'/restore',b.website,request)).state,'restored')
        assert.equal((await send(backup+'/restore',b.website,request)).state,'already-restored')
        const after=await list(await b.login())
        assert.deepEqual(after.map(({id,...r})=>r),before.map(({id,...r})=>r))
        assert.deepEqual((await send(reading,b.browser)).rows.map(({id,...r})=>r),links.map(({id,...r})=>r))
        assert.deepEqual((await send(prefs,b.website)).filters,[filter])
        assert.deepEqual(calls,[])
    }))

async function withIndexer(work){
    const requests=[]
    const server=require('node:http').createServer((req,res)=>{
        const url=new URL(req.url,'http://127.0.0.1')
        const id=url.pathname==='/fast'?url.searchParams.get('ids'):url.pathname.split('/')[2]
        requests.push([url.pathname,id])
        const fast=url.pathname==='/fast'
        const item={name:'Stored Harbor',version:'0.10',developer:'Fixture studio',tags:['strategy'],description:'A lasting description.'}
        const result=fast?{[id]:1700000000}:id==='99104'?{name:'Partial',version:'0.6',LAST_CACHED:1700000000}:id==='99105'?{INDEX_ERROR:'unavailable'}:item
        res.writeHead(200,{'Content-Type':'application/json'})
        res.end(JSON.stringify(result))
    })
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
    try{await work('http://127.0.0.1:'+server.address().port,requests)}
    finally{await new Promise(resolve=>server.close(resolve))}
}

test('selected private lookups reuse prior captures, obey the shared budget and resume after a restart',()=>
    withIndexer((indexer,requests)=>withSite(async ({restart,account,send})=>{
        await restart('',false,indexer)
        const a=await account('enrichment')
        const change=async(action,rows)=>(await send(manage,a.website,{action,rows,confirmed:true})).rows
        const key=({externalId,revision})=>({externalId,baseRevision:revision})
        const lookup=(row,status=200,checkRelease=false)=>send(games+'/enrich',a.website,{...key(row),checkRelease,confirmed:true},status)
        const stored=await change('save',['99103','99104','99105'].map(externalId=>({externalId,baseRevision:0,
            edits:{title:'Chosen name '+externalId,...(externalId==='99104'&&{description:'Keep this description.'}),
                ...(externalId==='99103'&&{version:'edited version',developer:'Edited studio',tags:['music'],description:'Owner description'})}})))
        const installs=await change('inventory',stored.slice(0,2).map(row=>({...key(row),inventory:{
            source:{provider:'F95',externalId:row.externalId},capturedAt,desktop:{installed:true,version:'0.9'}}})))
        stored.splice(0,2,...installs)
        const [complete,partial,broken]=await change('queue',stored.map(key))
        await lookup(broken,409,true)
        assert.equal(requests.length,0)
        const first=await lookup(complete,200,true)
        assert.equal(first.source,'provider')
        assert.equal(first.row.title,'Chosen name 99103')
        assert.equal(first.row.details.description,'Owner description')
        assert.equal(first.row.details.version,'edited version')
        assert.equal(first.row.latestVersion,'0.10')
        assert.equal(first.row.hasUpdate,true)
        assert.equal(first.row.verified,false)
        assert.equal(first.row.queued,false)
        assert.equal((await lookup(first.row)).source,'stored')
        assert.equal((await lookup(first.row,200,true)).source,'stored')
        await lookup(partial,429)
        assert.equal(requests.length,2)
        const wait=require('node:timers/promises').setTimeout
        await wait(3100)
        const second=await lookup(partial)
        assert.equal(second.row.details.version,'0.6')
        assert.equal(second.row.details.description,'Keep this description.')
        assert.equal(second.row.freshness,'stale')
        assert.equal(second.row.hasUpdate,null)
        assert.equal((await lookup(second.row)).source,'stored')
        await restart('',false,indexer)
        const current=(await send(games,a.website)).rows
        assert.deepEqual(current.filter(r=>r.queued).map(key),[key(broken)])
        assert.equal(current[0].details.description,first.row.details.description)
        assert.equal(current[0].hasUpdate,true)
        const file=await send(backup,a.website)
        const b=await account('private-restore')
        const body={backup:file,ownerId:b.owner,checksum:file.checksum,confirmed:true}
        assert.equal((await send(backup+'/restore',b.website,body)).state,'restored')
        assert.equal((await send(games,b.desktop)).rows[0].hasUpdate,true)
        const altered=structuredClone(file.library)
        altered.discoveries[0].card.release.url='https://example.test/file.zip'
        assert.throws(()=>validate(seal(altered)),{code:'invalid_backup'})
        await wait(3100)
        await lookup(broken,503)
        assert.deepEqual((await send(games,a.website)).rows[2],broken)
        assert.deepEqual(requests.map(r=>r[1]),['99103','99103','99104','99104','99105','99105'])
        assert.equal(await Source.countDocuments(),0)
    })))

test('a tracked-only public game transfers as a private page with history even on an empty, disconnected Website',async()=>{
    let file
    await withIndexer((indexer,requests)=>withSite(async ({account,restart,send})=>{
        await restart('',false,indexer)
        const a=await account('connected')
        const media={title:'Stored Harbor',kind:'GAME',allowPublicPlaceholder:true,
            externalRefs:[{provider:'F95',externalId:'99101',domain:'GAME'}]}
        const patch={rating:6,status:'playing',visibility:'private',installedVersion:{value:'0.9'},lastPlayedVersion:{value:'0.8'}}
        const history=[{eventKey:'portable-play-1',kind:'played',occurredAt:capturedAt,version:{value:'0.8'},progress:24}]
        await send(api+'/imports',a.desktop,{savedWorkRevision:1,existing:'skip',rows:[{media,patch,history,baseRevision:0}]})
        const [page]=(await send(games,a.website)).rows
        assert.ok(page.verified&&page.trackedOnly&&page.hasUpdate)
        file=await send(backup,a.website)
        assert.equal(file.library.discoveries[0].card.capture.description,page.details.description)
        assert.equal(await Observation.countDocuments(),0)
        assert.equal(requests.length,2)
    }))
    await withSite(async ({account,restart,send,calls})=>{
        await restart('')
        const b=await account('offline'),c=await account('other')
        const body={backup:file,ownerId:b.owner,checksum:file.checksum,confirmed:true}
        assert.equal((await send(backup+'/restore',b.website,body)).state,'restored')
        const [page]=(await send(games,b.desktop)).rows
        assert.ok(page.privateTracking&&page.conflict&&!page.verified)
        assert.equal(page.trackingId,null)
        assert.equal(page.mediaId,null)
        assert.equal(page.tracking.rating,6)
        assert.equal(page.tracking.lastPlayedAt,capturedAt)
        assert.equal(page.installedVersion,'0.9')
        assert.equal(page.latestVersion,'0.10')
        assert.equal(page.hasUpdate,null)
        assert.equal(page.details.description,'A lasting description.')
        assert.deepEqual(page.details.tags,['strategy'])
        assert.equal(page.returnUrl,'https://f95zone.to/threads/99101/')
        assert.deepEqual((await send(games,c.website)).rows,[])
        assert.equal(await Source.countDocuments(),0)
        assert.deepEqual(calls,[])
    })
})

test('populated destinations accept selected new private pages without replacing existing games, places or history',()=>
    withSite(async ({account,send,calls,restart})=>{
        const a=await account('copy-from'),b=await account('copy-to'),c=await account('another-user')
        const save=(who,id,title)=>send(manage,who.website,{action:'save',confirmed:true,rows:[{externalId:id,baseRevision:0,edits:{title}}]})
        const first=(await send(games,a.browser,submit)).rows[0]
        await send(manage,a.website,{action:'inventory',confirmed:true,rows:[{externalId,baseRevision:first.revision,
            inventory:{source,capturedAt,desktop:{installed:true,version:'0.9'}}}]})
        await save(a,'99103','Old name')
        await save(a,'99104','Other new game')
        await send(reading,a.website,manual)
        const same={...manual,url:'https://reader.example.test/chapter/222'}
        await send(reading,a.website,same)
        await save(b,'99103','Kept destination title')
        await send(reading,b.website,{...same,title:'Keep this place'})
        const doc=await send(backup,a.website)
        const review=async()=>send(backup+'/preview',b.website,{backup:doc})
        const result=await review()
        assert.equal(result.state,'conflict')
        // Mongo upserts and application inserts use different ObjectId generators.
        // The preview keys are positions in this exact backup, never save order.
        const {discoveries,readingLinks}=doc.library
        const gameKey=id=>'g'+discoveries.findIndex(row=>row.threadId===id)
        const placeKey=url=>'r'+readingLinks.findIndex(row=>row.entry.url===url)
        const selected=gameKey(externalId),existing=gameKey('99103'),changed=gameKey('99104')
        const place=placeKey(manual.url),duplicate=placeKey(same.url)
        assert.deepEqual(result.additions,{keys:[selected,changed].sort().concat(place),existing:2,excluded:0})
        const reversed=structuredClone(doc.library)
        reversed.discoveries.reverse()
        reversed.readingLinks.reverse()
        const another=await send(backup+'/preview',b.website,{backup:seal(reversed)})
        const allowed=another.additions.keys.map(k=>k[0]==='g'?reversed.discoveries[Number(k.slice(1))].threadId:
            reversed.readingLinks[Number(k.slice(1))].entry.url)
        assert.deepEqual(allowed.sort(),[externalId,'99104',manual.url].sort())
        const payload={ownerId:b.owner,checksum:doc.checksum,confirmed:true,backup:doc}
        await send(backup+'/restore',b.website,payload,409)
        const copy=(keys,status=200,who=b.website,extra={})=>send(backup+'/copy-private',who,{...payload,keys,...extra},status)
        await copy([selected],403,b.browser)
        await copy([selected],400,c.website)
        await copy([selected],400,b.website,{confirmed:false})
        await copy([selected,selected],400)
        await copy([selected,existing],409)
        await copy([selected,duplicate],409)
        await copy(['g9999'],409)
        assert.equal((await send(games,b.website)).rows.length,1)
        await save(b,'99104','Changed while preview open')
        await copy([selected,place,changed],409)
        assert.deepEqual((await review()).additions.keys,[selected,place])
        const receipt=await copy([selected,place])
        assert.deepEqual(receipt,{ownerId:b.owner,checksum:doc.checksum,state:'copied',games:1,readingLinks:1})
        assert.equal((await copy([place,selected])).state,'already-copied')
        await restart('')
        const fresh=await b.login()
        const pages=(await send(games,fresh)).rows
        assert.equal(pages.length,3)
        const stored=pages.find(r=>r.externalId===externalId)
        assert.equal(stored.installation,'unknown')
        assert.equal(stored.details.description,metadata.description)
        assert.deepEqual(stored.details.links,[link])
        assert.equal(stored.trackingId,null)
        assert.equal(pages.find(r=>r.externalId==='99103').title,'Kept destination title')
        assert.equal(pages.find(r=>r.externalId==='99104').title,'Changed while preview open')
        const links=(await send(reading,fresh)).rows
        assert.equal(links.length,2)
        assert.equal(links.find(r=>r.url===same.url).title,'Keep this place')
        assert.equal(links.find(r=>r.url===manual.url).readAt,manual.readAt)
        assert.deepEqual((await review()).additions.keys,[])
        assert.equal((await send(games,c.website)).rows.length,0)
        assert.equal((await send(games,a.website)).rows.find(row=>row.externalId===externalId).installation,'installed')
        assert.equal(await Source.countDocuments(),0)
        assert.equal(await Item.countDocuments(),0)
        assert.deepEqual(calls,[])
    }))

test('a local, unverified enrollment is searchable without conferring public identity or a closure receipt',()=>
    withSite(async ({account,restart,send,calls})=>{
        await restart('')
        const a=await account('unverified-game'),b=await account('other-games')
        const media={title:'Local Harbor',kind:'GAME',allowPublicPlaceholder:true,
            externalRefs:[{provider:'F95',externalId:'99107',domain:'GAME'}]}
        const patch={rating:5,status:'planning',visibility:'private',notes:'Keep history'}
        await send(api+'/imports',a.desktop,{savedWorkRevision:1,existing:'skip',rows:[{media,patch,baseRevision:0}]})
        const rows=async who=>(await send(games,who)).rows
        const [page]=await rows(a.website)
        assert.ok(page.privateTracking&&page.trackedOnly&&page.conflict&&!page.verified)
        assert.equal(page.tracking.rating,5)
        assert.equal(page.trackingId,null)
        assert.equal(page.mediaId,null)
        assert.equal(page.hasUpdate,null)
        assert.equal(page.externalId,'99107')
        assert.equal(await Observation.countDocuments(),0)
        assert.deepEqual(await rows(b.website),[])
        const edit={externalId:'99107',baseRevision:0,edits:{description:'Saved locally.'}}
        await send(manage,b.website,{action:'edit',rows:[edit],confirmed:true},409)
        await send(manage,a.website,{action:'edit',rows:[edit],confirmed:true})
        const before=await rows(a.browser)
        assert.equal(before.length,1)
        await send(games+'/enrich',a.website,{externalId:'99107',baseRevision:before[0].revision,confirmed:true},409)
        assert.equal(before[0].details.description,'Saved locally.')
        assert.equal(before[0].tracking.rating,5)
        assert.equal(before[0].trackingId,null)
        await restart('')
        assert.deepEqual(await rows(a.desktop),before)
        assert.equal(await Item.countDocuments({user:a.owner}),1)
        assert.deepEqual(calls,[])
    }))
