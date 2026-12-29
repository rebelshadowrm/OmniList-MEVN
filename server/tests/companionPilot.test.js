const {test}=require('node:test')
const assert=require('node:assert/strict')
const {randomUUID}=require('node:crypto')
const {withSite,api,batches}=require('./fixtures/recoverySite.cjs')
const {accountSave}=require('../../shared/companion/v1/fixtures/saved-work-v1.synthetic.json')
const {Observation}=require('../models/discovery')
const Item=require('../models/mediaListItem')
const Source=require('../models/entitySource')
const {GameSourceClaim}=require('../models/companion')
const {releaseSummary}=require('../utils/discoveryStatus')

const interests=api+'/game-interests'
const readback=api+'/reading-inventory/readback'
const date='2026-12-01T10:00:00.000Z'

test('VIZ action links keep exact pages, reject other queries and respect the owner choice across readers',()=>
    withSite(async ({account,send,restart})=>{
        const a=await account('multiple-places')
        assert.equal((await send(api+'/capabilities')).savedWork.readingProgress.vizActionRead,true)
        const series='synthetic-direct-18109'
        const viz=chapter=>({
            resumeUrl:'https://www.viz.com/shonenjump/'+series+'-chapter-'+chapter+'/chapter/'+(chapter+100)+'/?action=read',
            resumeChapter:String(chapter),observedAt:new Date(Date.UTC(2026,0,1,0,chapter)).toISOString(),
        })
        const input={sourceKey:'3'.repeat(64),title:'Synthetic Direct 18109',medium:'MANGA',status:'completed',
            source:{series,chapterPattern:'viz-shonen-jump',resumeUrl:viz(12).resumeUrl,observations:[viz(11),viz(12)]},
            progress:{resumeChapter:'12',completedChapter:'41',observedAt:viz(12).observedAt}}
        const submit=async (row,status=202)=>{
            const stage=await send(batches,a.browser,{captures:[row],savedWorkRevision:1,allowProviders:true},status)
            if(status===202) return (await send(batches+'/'+stage.batchId+'/process',a.browser,{})).outcomes[0]
        }
        for (const wrong of [viz(11).resumeUrl+'&extra=1',viz(11).resumeUrl+'#page',
            viz(11).resumeUrl.replace(series,'different-series'),viz(11).resumeUrl.replace('chapter-11','chapter-19')]) {
            const row=structuredClone(input)
            row.source.observations[0].resumeUrl=wrong
            await submit(row,400)
        }
        const primary=await submit(input)
        assert.equal(primary.resolution,'identified')
        const manga={resumeUrl:'https://mangak.io/'+series+'/chapter-10',resumeChapter:'10',observedAt:date}
        const other=await submit({...input,sourceKey:'4'.repeat(64),source:{series,resumeUrl:manga.resumeUrl,observations:[manga]},
            progress:{resumeChapter:'10',observedAt:date}})
        assert.equal(other.trackingId,primary.trackingId)
        const route='/api/work-tracking/'+primary.mediaId
        const saved=await send(route+'/positions',a.website)
        assert.equal(saved.entries.length,3)
        const earlier=saved.entries.find(entry=>entry.resumeUrl===viz(11).resumeUrl)
        const {trackingId,sourceKey}=primary
        const chosen=await send(route+'/resume',a.website,{trackingId,sourceKey,eventKey:earlier.eventKey,
            baseTrackingRevision:saved.trackingRevision,baseSourceRevision:earlier.sourceRevision})
        assert.equal(chosen.binding.tracking.completedChapter,'41')
        assert.equal(chosen.binding.tracking.status,'completed')
        await restart('')
        const otherSource=saved.entries.find(entry=>entry.sourceKey===other.sourceKey)
        const progress=api+'/reading-inventory/'+trackingId+'/sources/'+other.sourceKey+'/progress'
        const change={baseTrackingRevision:chosen.binding.trackingRevision,baseSourceRevision:otherSource.sourceRevision,
            observation:{resumeUrl:'https://mangak.io/'+series+'/chapter-14',resumeChapter:'14',observedAt:'2026-12-02T10:00:00.000Z'}}
        const late=await send(progress,a.browser,change)
        assert.equal(late.projected,false)
        assert.deepEqual((await send(route,await a.login())).resume,{url:viz(11).resumeUrl,chapter:'11'})
        assert.equal((await send(route+'/positions',a.website)).entries.length,4)
        const fresh=await send(progress,a.browser,{...change,observation:{...change.observation,observedAt:new Date(Date.now()+10).toISOString()}})
        assert.equal(fresh.projected,true)
        assert.equal(fresh.binding.tracking.completedChapter,'41')
        assert.equal((await send(route,a.website)).resume.url,change.observation.resumeUrl)
        const backup=await send('/api/library-backup',a.website)
        assert.equal(backup.library.sources.length,2)
        assert.equal(backup.library.observations.length,5)
    }))

test('game inbox compares the specific copy, retains play history, and labels stale evidence',()=>{
    const now=Date.parse(date)
    const source={_id:'verified',source:'F95',externalId:'99101',metadata:{currentVersion:'0.10'},
        lastSuccessAt:date,freshUntil:new Date(now+1000)}
    const record={path:'fixture',decision:'source',threadId:'99101',personal:{versions:{owned:'0.9'}}}
    const game={installedVersion:{value:'0.10',sourceRecordId:'verified'},playedVersion:{value:'0.8'}}
    const summary=(row=record,time=now)=>releaseSummary(row,null,game,[source],{occurredAt:date,version:{value:'0.7'}},time)
    assert.equal(summary().installedVersion,'0.9')
    assert.equal(summary().lastPlayedAt,date)
    assert.equal(summary().lastPlayedVersion,'0.7')
    assert.equal(summary().releases[0].versionState,'newer')
    assert.equal(summary().releases[0].freshness,'fresh')
    assert.equal(summary(record,now+1000).releases[0].freshness,'stale')
    assert.equal(summary({...record,installation:'not_installed'}).installedVersion,null)
    assert.equal(summary({...record,threadId:'99102'}).releases[0].versionState,'unknown')
    assert.equal(summary({...record,path:null}).releases[0].versionState,'same')
    source.metadata.currentVersion='season-two'
    assert.equal(summary().releases[0].versionState,'review')
    source.error={code:'rate_limit'}
    assert.equal(summary().releases[0].freshness,'stale')
})
const discovery=(count=53)=>({format:'omnilist.game-discovery',version:1,exportedAt:date,
    records:Array.from({length:count},(_,i)=>({id:randomUUID(),aliases:[],discoveredAt:date,
        title:'Same title',sources:[{provider:'F95',externalId:String(99101+i)}]}))})

test('game interest is explicit, paginated, private, replayable and independent of provider verification',()=>
    withSite(async ({account,send,restart})=>{
        const a=await account('interest-a'),b=await account('interest-b')
        const content=discovery()
        content.records.push({...content.records[0],id:randomUUID(),title:'Same title v0.10'})
        const body={confirmed:true,archiveById:false,content}
        const key=randomUUID()
        const save=()=>send(interests,a.browser,body,200,key)
        assert.equal((await send(api+'/capabilities')).savedWork.gameInterests.revision,1)
        await send(interests,a.desktop,body,403)
        await send(interests,a.browser,{content},400)
        await send(interests,a.browser,{...body,content:discovery(101)},400)
        const unsafe=discovery(2)
        unsafe.records[1].url='https://example.test/private'
        await send(interests,a.browser,{...body,content:unsafe},400)
        assert.deepEqual((await send(interests,a.browser)).rows,[])
        const first=await save()
        assert.equal(first.ownerId,a.owner)
        assert.equal(first.rows.length,53)
        assert.ok(first.rows.every(r=>r.state==='watchlist'&&!r.trackingId&&!r.mediaId&&!r.verified&&!r.conflict))
        assert.equal(await Source.countDocuments(),0)
        assert.equal(await Item.countDocuments(),0)
        assert.equal((await Observation.findOne({user:a.owner,key:'F95:99101'})).provenance.length,2)
        await restart()
        assert.deepEqual(await save(),first)
        await send(interests,a.browser,{...body,content:discovery(1)},409,key)
        const page=await send(interests,a.desktop)
        assert.equal(page.rows.length,50)
        const last=await send(interests+'?after='+page.next,a.desktop)
        assert.equal(last.rows.length,3)
        assert.equal(last.next,null)
        assert.deepEqual([...page.rows,...last.rows],first.rows)
        assert.deepEqual(await send(interests,b.browser),{ownerId:b.owner,rows:[],next:null})
        const item=page.rows[0]
        await send('/api/discovery/'+item.id,a.website,{action:'state',state:'ignored',revision:item.revision},200,randomUUID(),'PATCH')
        const next=await send(interests,a.browser,body)
        assert.equal(next.rows.find(r=>r.id===item.id).state,'ignored')
        await send('/api/discovery/'+item.id,a.website,{action:'state',state:'watchlist',revision:item.revision},409,randomUUID(),'PATCH')
        const game=structuredClone(accountSave.gameImport)
        game.rows[0].media.externalRefs=[{domain:'GAME',provider:'F95',externalId:'99104'}]
        await send(api+'/imports',a.desktop,game)
        assert.equal(await GameSourceClaim.countDocuments({owner:a.owner,externalId:'99104'}),1)
        const conflict=(await send(interests,a.browser)).rows.find(r=>r.externalId==='99104')
        assert.ok(conflict.conflict&&!conflict.verified&&!conflict.trackingId)
        assert.equal(await Observation.countDocuments({user:a.owner}),53)
    }))

test('batch owner readback checks exact source pairs, paginates events and reflects current decisions across devices',()=>
    withSite(async ({account,send,restart})=>{
        const a=await account('reading-a'),b=await account('reading-b')
        const batch=structuredClone(accountSave.readingBatch)
        const row=batch.captures[0]
        const first=await send(batches,a.browser,batch,202)
        const path=batches+'/'+first.batchId
        const [result]=(await send(path+'/process',a.browser,{})).outcomes
        const {sourceKey,trackingId}=result
        const unknown={trackingId,sourceKey:'2'.repeat(64)}
        const request={items:[{trackingId,sourceKey},unknown]}
        const read=()=>send(readback,a.browser,request)
        assert.deepEqual((await send(api+'/capabilities')).savedWork.readingReadback,{revision:1,limit:50})
        await send(readback,a.desktop,request,403)
        await send(readback,a.browser,{items:[]},400)
        await send(readback,a.browser,{items:[unknown,unknown]},400)
        await send(readback,a.browser,{items:Array(51).fill(unknown)},400)
        const other=await send(readback,b.browser,request)
        assert.equal(other.ownerId,b.owner)
        assert.ok(other.items.every(r=>r.missing&&!r.binding&&!r.rows&&!r.observations))
        const preview=await read()
        assert.equal(preview.ownerId,a.owner)
        const [saved,missing]=preview.items
        assert.deepEqual(missing,{...unknown,missing:true})
        assert.equal(saved.rows[0].resolution,'ambiguous')
        const binding=await send(api+'/reading-inventory/'+trackingId+'?savedWorkRevision=1',a.browser)
        assert.deepEqual(saved.binding,binding.binding)
        assert.deepEqual(saved.rows,binding.rows)
        assert.equal(saved.observations.length,3)
        const choice={sourceKey,choiceId:result.choices[0].choiceId,baseEvidenceRevision:result.evidenceRevision,
            mediaRevision:result.saved.mediaRevision,trackingRevision:result.saved.trackingRevision}
        await send(path+'/review',a.browser,choice)
        row.source.observations=Array.from({length:50},(_,i)=>({resumeUrl:'https://mangak.io/synthetic-harbor/chapter-'+(i+100),
            resumeChapter:String(i+100),observedAt:new Date(Date.UTC(2026,0,1,0,i)).toISOString()}))
        const second=await send(batches,a.browser,batch,202)
        await send(batches+'/'+second.batchId+'/process',a.browser,{})
        await restart()
        const [after]=(await read()).items
        assert.equal(after.rows[0].resolution,'identified')
        assert.equal(after.trackingId,trackingId)
        assert.equal(after.binding.tracking.resumeChapter,'35')
        assert.equal(after.observations.length,50)
        const extra=await send(api+'/reading-inventory/'+trackingId+'/sources/'+sourceKey+'/observations?after='+after.next,a.browser)
        assert.equal(extra.observations.length,3)
        assert.equal(new Set([...after.observations,...extra.observations].map(o=>o.eventKey)).size,53)
        const work='/api/work-tracking/'+after.binding.mediaId
        await send(work+'/positions',b.website,undefined,404)
        await send(work+'/positions',a.browser,undefined,403)
        const positions=await send(work+'/positions',a.website)
        assert.equal(positions.entries.length,50)
        assert.equal(positions.ownerId,a.owner)
        const older=await send(work+'/positions?after='+positions.next,a.website)
        assert.equal(older.entries.length,3)
        const event=older.entries.find(e=>e.resumeChapter==='34')
        const change={trackingId,sourceKey,eventKey:event.eventKey,baseTrackingRevision:after.binding.trackingRevision,
            baseSourceRevision:event.sourceRevision}
        await send(work+'/resume',b.website,change,404)
        await send(work+'/resume',a.website,{...change,resumeUrl:'https://example.test'},400)
        const choiceKey=randomUUID()
        const choose=()=>send(work+'/resume',a.website,change,200,choiceKey)
        const chosen=await choose()
        assert.deepEqual(await choose(),chosen)
        assert.equal(chosen.binding.tracking.resumeChapter,'34')
        assert.equal(chosen.binding.tracking.completedChapter,'34')
        assert.equal(chosen.binding.tracking.status,'reading')
        await send(work+'/resume',a.website,change,409)
        const fresh=await a.login()
        assert.equal((await send(work,fresh)).resume.url,event.resumeUrl)
        const profile=await send('/api/profile/reading-a',fresh)
        const personal=profile.rows.find(row=>row._id===trackingId)
        assert.equal(personal.reading,undefined)
        assert.equal(personal.progress,34)
        assert.ok(!JSON.stringify(profile).includes(event.resumeUrl))
        assert.doesNotMatch(JSON.stringify(await send('/api/profile/reading-a',b.website)),/mangak|reading-a.*sourceKey/)
        const selected=(await read()).items[0]
        assert.equal(selected.rows[0].selected,true)
        assert.equal(selected.rows[0].resumeUrl,event.resumeUrl)
        assert.equal((await send(work+'/positions?after='+positions.next,fresh)).entries.length,3)
    }))
