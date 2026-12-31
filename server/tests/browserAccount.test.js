const test = require('node:test')
const assert = require('node:assert/strict')
const {createHash,randomUUID} = require('node:crypto')
const {withSite,api,batches} = require('./fixtures/recoverySite.cjs')
const {seedReading} = require('./fixtures/accountReading.cjs')
const {ReadingRecovery,PrivateReading,ReadingObservation} = require('../models/companion')
const Item = require('../models/mediaListItem')
const Entity = require('../models/catalogEntity')
const User = require('../models/user/user')
const Batch = require('../models/readingBatch')
const {positionMatches,catalogUrl} = require('../utils/readerLocation')
const {request} = require('../utils/readingBatchInput')
const {readingResume} = require('../utils/readingResumeInput')
const {inventoryRow} = require('../utils/readingInventoryInput')
const {tracking} = require('../utils/companionInput')
const {recordDetail} = require('../services/readingPage')

const hash = t=>createHash('sha256').update(t).digest('hex')
const root = 'https://mangak.io/lanterns'
const observedAt='2026-12-10T12:00:00.000Z'
const capture = (chapter='12')=>({
    sourceKey:hash('lanterns'),title:'Paper Lanterns',medium:'MANGA',status:'reading',
    source:{series:'lanterns',resumeUrl:root+'/chapter-'+chapter},
    progress:{resumeChapter:chapter,observedAt},
})
const payload = (...captures)=>({savedWorkRevision:1,captures})
const library=batches+'/library?account=1'
const expected = ({sourceKey,mediaId,trackingId,mediaRevision,sourceRevision}) =>
    ({sourceKey,mediaId,trackingId,mediaRevision,sourceRevision})

test('reader locations distinguish actual pages from catalog and series links',()=>{
    assert.equal(recordDetail('MANGAUPDATES',{latest_chapter:'120'}).chapters,undefined)
    assert.equal(recordDetail('KITSU',{data:{attributes:{chapterCount:120}}}).chapters,120)
    const isInvalid = f=>assert.throws(f,e=>e.code==='invalid_request')
    for (const host of ['anilist.co','sub.anilist.co','www.anilist.co.','ANILIST.CO:443']) {
        const origin='https://'+host, url=origin+'/manga/55/chapter-12'
        assert.equal(catalogUrl(url),true)
        assert.equal(positionMatches(url,'12'),false)
        isInvalid(()=>request(payload({...capture(),source:{resumeUrl:url}})))
        isInvalid(()=>request(payload({...capture(),source:{...capture().source,observations:[{resumeUrl:url,resumeChapter:'12',observedAt}]}})))
        isInvalid(()=>tracking({readingSources:[{url,label:'Catalog'}]}))
        isInvalid(()=>readingResume({source:{origin,series:'55',pattern:'^/manga/([^/]+)/chapter-([^/]+)$'},chapter:'12',url}))
        isInvalid(()=>inventoryRow({origin,sourceKey:hash('reader'),title:'Paper Lanterns',series:'55',
            observations:[{url,chapter:'12',availability:'unchecked'}]}))
    }
    assert.ok(positionMatches(root+'/chapter-12','12'))
    assert.ok(positionMatches(root+'/chapter-12','chapter-12'))
    assert.ok(!positionMatches(root+'/chapter-12','13'))
    assert.ok(!positionMatches(root,'12'))
    assert.ok(!positionMatches(root+'/chapter-12?access_token=private','12'))
    assert.ok(positionMatches('https://mangabuddy.com/lanterns/chapter-12','12'))
    assert.ok(positionMatches('https://mangak.io/manga/lanterns/chapter-12','12',{series:'lanterns'}))
    assert.ok(positionMatches('https://www.viz.com/shonenjump/paper-lanterns-chapter-12/chapter/303?action=read','12'))
    assert.ok(positionMatches('https://reader.example.test/series/paper/part/12','12',
        {series:'paper',pattern:'^/series/([^/]+)/part/([^/]+)$'}))
    const viewer='https://www.webtoons.com/en/fantasy/lanterns/episode-7/viewer?title_no=123&episode_no=9'
    assert.ok(positionMatches(viewer,'7',{series:'123'}))
    assert.ok(positionMatches(viewer,'9',{series:'123'}))
    assert.ok(!positionMatches(viewer,'6',{series:'123'}))
    assert.ok(!positionMatches(viewer,'7',{series:'124'}))
    assert.ok(!positionMatches(viewer+'&episode_no=9','7'))
    isInvalid(()=>request(payload({...capture('9'),source:{resumeUrl:viewer,series:'193'}})))
    isInvalid(()=>request(payload({...capture('99'),source:{series:'lanterns',resumeUrl:root+'/chapter-1'}})))
})

test('a clean Browser joins all 195 tracked comics, private stars and exact links without importing the list again',async()=>withSite(async ({send,account,restart,calls})=>{
    const me=await account('library-owner'),other=await account('library-visitor')
    const entries=Array.from({length:195},(_,i)=>({title:'Shelf volume '+i,status:'planning',anilistId:String(80000+i)}))
    entries[0]={...entries[0],title:'Paper Lanterns',status:'reading',progress:10,rating:8,chapterCount:20,publishedComplete:true}
    entries[1]={title:'Beneath the Pines',kind:'MANHWA',status:'completed',progress:50,chapterCount:50}
    entries[2]={title:'A Tide of Stars',kind:'MANHUA',status:'reading',progress:110}
    entries[3]={title:'Morning Tram',kind:'WEBCOMIC',lastReadAt:observedAt}
    const [first,second,third,fourth]=await seedReading(me.owner,entries)
    await seedReading(other.owner,[{title:'Another owner'}])
    await User.updateOne({_id:me.owner},{$push:{'userProfile.favorites.mediaFavorites':{media:{
        entityRef:{provider:'ANILIST',domain:'MANGA',externalId:'80004',key:'ANILIST:MANGA:80004'}}}}})
    const accountRows=async()=>{
        let path=library
        const rows=[],pages=[]
        while (path) {
            const page=await send(path,me.browser)
            assert.equal(page.ownerId,me.owner)
            assert.equal(page.accountList,true)
            rows.push(...page.rows)
            pages.push(page.rows.length)
            path=page.next?library+'&after='+page.next:null
            assert.ok(pages.length<=4)
        }
        assert.deepEqual(pages,[50,50,50,45])
        assert.equal(new Set(rows.map(r=>r.trackingId)).size,195)
        return rows
    }
    const before=await accountRows()
    assert.ok(before.every(r=>!r.sources.length))
    assert.equal(before[0].status,'reading')
    assert.equal(before[0].publishedComplete,true)
    assert.equal(before[0].chaptersRead,10)
    assert.equal(before[0].chapterCount,20)
    assert.equal(before[0].path,'/manga/80000')
    assert.equal(before[0].lastReadAt,null)
    assert.equal(before[1].status,'completed')
    assert.equal(before[1].publishedComplete,false)
    assert.equal(before[1].path,'/manga/'+second.mediaId)
    assert.equal(before[2].chapterCount,null)
    assert.equal(before[2].mediaId,third.mediaId)
    assert.equal(before[3].lastReadAt,observedAt)
    assert.equal(before[3].mediaId,fourth.mediaId)
    assert.equal(before[4].favorite,true)
    assert.deepEqual((await send(batches+'/library',me.browser)).rows,[])
    await send(library,me.desktop,undefined,403)
    await send(library,me.website,undefined,403)
    await send(api+'/reading-shelf',me.browser,undefined,403)
    await send(library+'&after=no',me.browser,undefined,400)
    const star={...first,favorite:true}
    await send(batches+'/favorite',other.browser,star,409)
    await send(batches+'/favorite',me.browser,{...star,mediaId:second.mediaId},409)
    await send(batches+'/favorite',me.browser,{...star,favorite:'true'},400)
    assert.deepEqual(await send(batches+'/favorite',me.browser,star),{ownerId:me.owner,...star})
    assert.equal((await User.findById(me.owner).lean()).userProfile.favorites.mediaFavorites.length,1)
    const reader=capture()
    reader.source.observations=['8','12'].map(n=>({resumeUrl:root+'/chapter-'+n,resumeChapter:n,observedAt}))
    const catalog='https://anilist.co/manga/80000/Paper-Lanterns/'
    await send(batches+'/preview',me.browser,payload({...reader,source:{resumeUrl:catalog}}),400)
    await send(batches,me.browser,payload({...reader,source:{resumeUrl:catalog}}),400)
    await send(api+'/reading-links',me.browser,{title:reader.title,url:catalog,chapter:'12'},400)
    const preview = await send(batches+'/preview',me.browser,payload(reader))
    const ready = preview.rows[0]
    assert.equal(ready.state,'ready')
    assert.equal(ready.trackingId,first.trackingId)
    assert.equal(ready.mediaId,first.mediaId)
    assert.equal(await Batch.countDocuments(),0)
    assert.equal(await ReadingRecovery.countDocuments(),0)
    const stage=async (item,row)=>{
        const body={...payload(item),expected:[expected(row)]}
        const key=randomUUID()
        const receipt=await send(batches,me.browser,body,202,key)
        assert.equal((await send(batches,me.browser,body,202,key)).batchId,receipt.batchId)
        return (await send(batches+'/'+receipt.batchId+'/process',me.browser,{})).outcomes[0]
    }
    assert.equal((await stage(reader,{...ready,mediaId:second.mediaId})).reason,'match-changed')
    assert.equal(await ReadingRecovery.countDocuments(),0)
    const saved=await stage(reader,ready)
    assert.equal(saved.trackingId,first.trackingId)
    assert.equal(saved.saved.tracking.rating,8)
    assert.equal(saved.saved.tracking.progress,10)
    assert.equal(saved.saved.tracking.status,'reading')
    assert.equal(saved.saved.tracking.resumeChapter,'12')
    assert.equal((await stage(reader,ready)).reason,'match-changed')
    const webtoon='https://www.webtoons.com/en/fantasy/lanterns/episode-7/viewer?title_no=123&episode_no=9'
    const alt={...capture('7'),sourceKey:hash('webtoon'),source:{series:'123',resumeUrl:webtoon,
        observations:[{resumeUrl:webtoon,resumeChapter:'7',observedAt}]}}
    const secondReady=(await send(batches+'/preview',me.browser,payload(alt))).rows[0]
    assert.equal((await stage(alt,secondReady)).trackingId,first.trackingId)
    const obsolete=hash('old-catalog')
    await ReadingRecovery.create({owner:me.owner,sourceKey:obsolete,trackingId:first.trackingId,resolution:'identified',
        capture:{title:reader.title,resumeUrl:catalog,origin:'https://anilist.co',resumeChapter:'12'}})
    await PrivateReading.create({owner:me.owner,digest:hash(catalog),entry:{title:reader.title,url:catalog},revision:1,capturedAt:new Date()})
    await ReadingObservation.create({owner:me.owner,sourceKey:reader.sourceKey,eventKey:hash('past'),resumeUrl:catalog,resumeChapter:'12',observedAt})
    await restart()
    const after=await accountRows()
    assert.equal(after[0].favorite,true)
    assert.equal(after[0].lastReadAt,observedAt)
    assert.equal(after[0].sources.length,2)
    assert.equal(after[0].selectedSourceKey,reader.sourceKey)
    assert.equal(after[0].chaptersRead,10)
    assert.equal(after[0].resumeChapter,'12')
    assert.ok(after[0].sources.find(s=>s.sourceKey===reader.sourceKey).positions.some(p=>p.url.endsWith('chapter-8')))
    assert.ok(after[0].sources.find(s=>s.sourceKey===alt.sourceKey).url===webtoon)
    assert.ok(!JSON.stringify(after).includes('anilist.co'))
    assert.deepEqual((await send(api+'/reading-links',me.browser)).rows,[])
    assert.equal((await send(api+'/reading-inventory/readback',me.browser,{items:[{trackingId:first.trackingId,sourceKey:obsolete}]})).items[0].missing,true)
    assert.equal(await ReadingRecovery.countDocuments({sourceKey:obsolete}),1)
    assert.equal((await send(library,other.browser)).rows.length,1)
    assert.equal(await Item.countDocuments({user:me.owner}),195)
    assert.deepEqual(calls,[])
    await send(batches+'/favorite',me.browser,{...star,favorite:false})
    assert.equal((await send(library,me.browser)).rows[0].favorite,false)
}))

test('the owner list retains private manual works and refuses sources rebound to a different edition',()=>withSite(async ({account,send})=>{
    const me=await account('private-and-shared')
    const [a,b,manual]=await seedReading(me.owner,[{title:'By the Sea'},{title:'Mist Valley'},{title:'My Notebook'}])
    await Entity.updateOne({_id:manual.mediaId},{$set:{provisionalOwner:me.owner}})
    const chapters=[a,b].map((work,i)=>({...capture(),title:['By the Sea','Mist Valley'][i],sourceKey:hash('example-'+i),
        source:{series:'series-'+i,resumeUrl:'https://mangak.io/series-'+i+'/chapter-12'}}))
    await ReadingRecovery.insertMany([a,b].map(({trackingId,mediaId},i)=>({owner:me.owner,trackingId,mediaId,
        sourceKey:chapters[i].sourceKey,sourceRevision:1,resolution:'identified',
        capture:{...chapters[i].source,origin:'https://mangak.io',resumeChapter:'12'}})))
    const check=async()=>(await send(batches+'/preview',me.browser,payload(...chapters))).rows
    assert.deepEqual((await check()).map(row=>row.state),['ready','ready'])
    await ReadingRecovery.updateOne({trackingId:b.trackingId},{$set:{mediaId:a.mediaId}})
    assert.deepEqual((await check()).map(row=>row.state),['ready','held'])
    const rows=(await send(library,me.browser)).rows
    assert.equal(rows.length,3)
    assert.deepEqual(rows.map(row=>row.sources.length),[1,0,0])
    assert.equal(rows[2].path,'/library#tracking-'+manual.trackingId)
    const proof=await send(api+'/reading-inventory/readback',me.browser,{items:[{trackingId:b.trackingId,sourceKey:chapters[1].sourceKey}]})
    assert.equal(proof.items[0].missing,true)
    assert.equal(await ReadingRecovery.countDocuments(),2)
}))

test('series-only imports keep owner edits, then accept only the first real chapter on that same source',()=>withSite(async ({send,account})=>{
    const me=await account('series-reader')
    const [existing]=await seedReading(me.owner,[{title:'Paper Lanterns',status:'reading',rating:8,progress:10}])
    const stage=async (item,match)=>{
        const request={...payload(item),...(match&&{expected:[expected(match)]})}
        const receipt=await send(batches,me.browser,request,202,randomUUID())
        return (await send(batches+'/'+receipt.batchId+'/process',me.browser,{})).outcomes[0]
    }
    const preview=async item=>(await send(batches+'/preview',me.browser,payload(item))).rows[0]
    const series={sourceKey:hash('lanterns'),title:'Paper Lanterns',status:'planning',source:{series:'lanterns',resumeUrl:root}}
    const start=await stage(series)
    assert.equal(start.trackingId,existing.trackingId)
    assert.equal(start.saved.tracking.resumeChapter??null,null)
    assert.equal((await preview(series)).state,'held')
    assert.equal((await preview({...capture(),source:{series:'another',resumeUrl:'https://mangak.io/another/chapter-12'}})).state,'held')
    const ready=await preview(capture())
    assert.equal(ready.state,'ready')
    const chapter=await stage(capture(),ready)
    assert.equal(chapter.trackingId,existing.trackingId)
    assert.equal(chapter.saved.tracking.resumeChapter,'12')
    assert.equal(chapter.saved.tracking.rating,8)
    assert.equal(chapter.saved.tracking.progress,10)
    assert.equal(chapter.saved.tracking.status,'reading')
    const later=await stage(capture('18'),await preview(capture('18')))
    assert.equal(later.saved.tracking.resumeChapter,'12')
    const shelf=await send(library,me.browser)
    assert.equal(shelf.rows.length,1)
    assert.equal(shelf.rows[0].sources[0].url,root+'/chapter-12')
    assert.ok(shelf.rows[0].sources[0].positions.some(p=>p.url===root+'/chapter-18'))
    const tagged='https://mangak.io/titles/ABcd1234-paper-kite/Gx4hYz21-chapter-9'
    assert.ok(positionMatches(tagged,'9',{series:'ABcd1234-paper-kite'}))
    assert.ok(positionMatches(tagged.replace('chapter-9','chaper-9.5'),'9.5'))
    assert.ok(!positionMatches(tagged.replace('chapter-9','chaper-ad'),'ad'))
    assert.ok(!positionMatches(tagged.replace('chapter-9','chaper-9-extra'),'9-extra'))
    assert.ok(positionMatches(tagged,'Gx4hYz21-chapter-9',{series:'ABcd1234-paper-kite'}))
    assert.ok(!positionMatches(tagged,'9',{series:'abcd1234-paper-kite'}))
    assert.ok(!positionMatches(tagged.split('/Gx')[0],'9'))
}))

test('unfinished series accept exact chapter observations without moving the owner’s place or resolving the work',()=>withSite(async ({send,account,calls})=>{
    const me=await account('pending-chapters'),other=await account('another-reader')
    const chapter=value=>{
        const item=capture(value)
        item.source.observations=[{resumeUrl:item.source.resumeUrl,resumeChapter:value,observedAt}]
        return item
    }
    const preview=async item=>(await send(batches+'/preview',me.browser,payload(item))).rows[0]
    const stage=async (item,positions,user=me)=>{
        const request={...payload(item),...(positions&&{expected:[positions]})}
        const receipt=await send(batches,user.browser,request,202)
        return (await send(batches+'/'+receipt.batchId+'/process',user.browser,{})).outcomes[0]
    }
    const first=await stage(chapter('12'))
    assert.equal(first.resolution,'not-searched')
    await send(api+'/mutations',me.website,{type:'tracking',id:first.trackingId,baseRevision:first.saved.trackingRevision,
        patch:{rating:9,notes:'keep',progress:11}})
    const next=chapter('13')
    const {state,positions}=await preview(next)
    assert.equal(state,'held')
    assert.equal(positions.positionsOnly,true)
    const wrong=chapter('13')
    wrong.source.series='another'
    wrong.source.resumeUrl=wrong.source.observations[0].resumeUrl='https://mangak.io/another/chapter-13'
    assert.equal((await preview(wrong)).positions,undefined)
    assert.equal((await stage(wrong,positions)).reason,'match-changed')
    assert.equal((await stage(next,positions,other)).reason,'match-changed')
    assert.equal((await stage(next,{...positions,sourceRevision:positions.sourceRevision+1})).reason,'match-changed')
    const second=await stage(next,positions)
    assert.equal(second.trackingId,first.trackingId)
    assert.equal(second.saved.mediaId,first.mediaId)
    assert.equal(second.saved.tracking.rating,9)
    assert.equal(second.saved.tracking.progress,11)
    assert.equal(second.saved.tracking.notes,'keep')
    assert.equal(second.saved.tracking.resumeChapter,'12')
    assert.equal(second.resolution,first.resolution)
    assert.deepEqual(await stage(next,positions),second)
    const items=(await send(library,me.browser)).rows
    assert.equal(items.length,1)
    assert.equal(items[0].sources[0].url,root+'/chapter-12')
    assert.ok(items[0].sources[0].positions.some(item=>item.url===next.source.resumeUrl))
    assert.equal(await ReadingObservation.countDocuments({owner:me.owner}),2)
    assert.equal((await send(library,other.browser)).rows.length,0)
    assert.equal(calls.length,0)
}))

test('confident-only saves do not silently create intake pages when the catalog changes',async()=>withSite(async ({send,account})=>{
    const me=await account('match-reader')
    const title='Paper Lanterns'
    const add=name=>Entity.create({kind:'MANGA',title,titleKeys:['paper lanterns'],identityRevision:1,
        publication:{editionDetails:{creators:[name]}}})
    await add('Northbridge Studio')
    const body=payload(capture())
    const preview=async()=>(await send(batches+'/preview',me.browser,body)).rows[0]
    const match=await preview()
    assert.equal(match.state,'ready')
    assert.equal(match.trackingId,null)
    await add('Lakeline Studio')
    const stage=async b=>{
        const receipt=await send(batches,me.browser,b,202)
        return (await send(batches+'/'+receipt.batchId+'/process',me.browser,{})).outcomes[0]
    }
    assert.equal((await preview()).state,'ambiguous')
    assert.equal((await stage({...body,expected:[expected(match)]})).reason,'match-changed')
    assert.equal(await Item.countDocuments({user:me.owner}),0)
    assert.equal(await Entity.countDocuments(),2)
    assert.equal((await stage(body)).state,'review')
    const [card]=(await send(batches+'/library?decisions=1',me.browser)).rows
    assert.equal(card.capture.source.seriesUrl,root)
    assert.equal(card.capture.source.resumeUrl,root+'/chapter-12')
    assert.equal(card.outcome.choices.length,2)
    assert.ok(card.outcome.choices.every(c=>c.pageUrl==='/manga/'+c.mediaId && c.evidence.creators.length===1))
    await Batch.updateOne({_id:card.batchId},{$set:{'rows.0.capture.source.resumeUrl':'https://anilist.co/manga/44'}})
    assert.equal((await send(batches+'/library?decisions=1',me.browser)).rows.length,0)
}))

test('an explicit edition can reuse only the chosen owner row, then preview the bound reader again',()=>withSite(async ({account,send,restart})=>{
    const me=await account('reuse-edition')
    const title='Paper Lanterns'
    const [original]=await seedReading(me.owner,[{title,creators:['Northbridge Studio'],progress:8,rating:7,status:'on-hold'}])
    await Entity.create({kind:'MANGA',title,titleKeys:['paper lanterns'],identityRevision:1,
        publication:{editionDetails:{creators:['Lakeline Studio']}}})
    const start=await send(batches,me.browser,payload(capture()),202)
    const path=batches+'/'+start.batchId
    const [row]=(await send(path+'/process',me.browser,{})).outcomes
    const [card]=(await send(batches+'/library?decisions=1',me.browser)).rows
    const choice=card.outcome.choices.find(c=>c.mediaId===original.mediaId)
    assert.equal(choice.existingTrackingId,original.trackingId)
    const pick={sourceKey:row.sourceKey,choiceId:choice.choiceId,mediaId:row.mediaId,
        baseEvidenceRevision:row.evidenceRevision,trackingRevision:card.outcome.saved.trackingRevision,mediaRevision:row.saved.mediaRevision}
    await send(path+'/review',me.browser,{...pick,reuseTrackingId:row.trackingId},409)
    const saved=await send(path+'/review',me.browser,{...pick,reuseTrackingId:choice.existingTrackingId})
    assert.equal(saved.trackingId,original.trackingId)
    assert.equal(saved.mediaId,original.mediaId)
    await restart()
    assert.equal((await send(batches+'/library?decisions=1',me.browser)).rows.length,0)
    const changed=capture('15')
    const [match]=(await send(batches+'/preview',me.browser,payload(changed))).rows
    assert.equal(match.state,'ready')
    assert.equal(match.trackingId,original.trackingId)
    assert.equal(match.mediaId,original.mediaId)
    const receipt=await send(batches,me.browser,{...payload(changed),expected:[expected(match)]},202)
    assert.equal((await send(batches+'/'+receipt.batchId+'/process',me.browser,{})).outcomes[0].state,'linked')
    const list=(await send(library,me.browser)).rows
    assert.equal(list.length,1)
    assert.equal(list[0].status,'on-hold')
    assert.equal(list[0].chaptersRead,8)
    assert.equal(list[0].sources[0].chapter,'12')
    assert.ok(list[0].sources[0].positions.some(p=>p.url===root+'/chapter-15' && p.chapter==='15'))
    assert.equal((await Item.findById(original.trackingId).lean()).rating,7)
}))
