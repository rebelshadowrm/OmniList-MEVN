const test = require('node:test')
const assert = require('node:assert/strict')
const {createReadingProviderLookup} = require('../providers/readingCatalog')
const selected = ['KITSU', 'MANGAUPDATES']
const title = 'A Clockwork Garden'
const kitsu = (id, subtype) => ({id, type: 'manga', attributes: {canonicalTitle: title,
    slug: 'clockwork-garden', subtype, titles: {en:title, ko:'아카데미'},
    abbreviatedTitles:[title.toLowerCase(), 'CG', 'https://unsafe.example/']}})
const comic = kitsu('54597', 'oel'), novel = kitsu('54598', 'novel')
const mu = ({series_id:12345678901, title, type:'Manhwa', url:'https://www.mangaupdates.com/series/abc/work',
    associated:[{title:'Garden of Clockwork'},{title}], authors:[{name:'Example Creator',type:'Author'},{name:'Example Creator',type:'Artist'}],
    publishers:[{publisher_name:'Example Publisher',type:'English'}]})
const json = value => new Response(JSON.stringify(value),{headers:{'Content-Type':'application/json'}})
test('search transmits only explicitly selected public title and preserves comic/novel IDs',async()=>{
    const calls=[]
    const api=createReadingProviderLookup({fetcher:async(url,init)=>{
        calls.push([url,init]);return url.startsWith('https://kitsu.io')?json({data:[comic,novel]}):json({results:[{record:mu}]})
    }})
    const result=await api.lookupReadingProviders({title,providers:selected})
    assert.equal(result.state,'candidates')
    assert.deepEqual(result.candidates.map(({provider,externalId,kind})=>[provider,externalId,kind]),[
      ['KITSU','54597','WEBCOMIC'],['KITSU','54598','BOOK'],['MANGAUPDATES','12345678901','MANHWA']])
    assert.deepEqual(result.candidates[0].aliases,[{title:'아카데미',language:'ko'},{title:'CG',language:'und'}])
    assert.deepEqual(result.candidates[2].aliases,[{title:'Garden of Clockwork',language:'und'}])
    assert.deepEqual(result.candidates[2].creators,[{name:'Example Creator',role:'Author'},{name:'Example Creator',role:'Artist'}])
    assert.equal(result.candidates[2].attribution.name,'MangaUpdates')
    assert.equal(result.candidates[2].publishers[0].name,'Example Publisher')
    assert.ok(result.candidates.every(r=>r.reason==='provider_candidate'))
    assert.equal(calls[0][0],'https://kitsu.io/api/edge/manga?filter%5Btext%5D=A+Clockwork+Garden&page%5Blimit%5D=5')
    assert.equal(calls[0][1].method,'GET')
    assert.equal(calls[1][0],'https://api.mangaupdates.com/v1/series/search')
    assert.equal(calls[1][1].method,'POST')
    assert.deepEqual(JSON.parse(calls[1][1].body),{search:title,perpage:5})
    for(const [,r] of calls) {assert.equal(r.credentials,'omit');assert.equal(r.redirect,'error');assert.equal(r.referrerPolicy,'no-referrer');assert.ok(r.signal instanceof AbortSignal);
      assert.ok(!Object.keys(r.headers).some(key=>/authorization|cookie/i.test(key)))}
})
test('explicit detail follows matching public ID and linked creator relationships only',async()=>{
    const linked={...comic,attributes:{...comic.attributes,chapterCount:37,averageRating:'82.5',
        posterImage:{large:'https://media.kitsu.io/manga/54597/large.png'},
        coverImage:{original:'https://media.kitsu.io/manga/54597/banner.png'},
        synopsis:'A long story. '.repeat(80).trim(),startDate:'2023-02-03'},
        relationships:{staff:{data:[{type:'mangaStaff',id:'1'}]}}}
    const api=createReadingProviderLookup({fetcher:async(url)=>{
        if(url.startsWith('https://kitsu.io')) {
            assert.match(url,/\/manga\/54597\?include=staff\.person$/)
            return json({data:linked,included:[{type:'mangaStaff',id:'1',attributes:{role:'Story & Art'},relationships:{person:{data:{type:'people',id:'51'}}}},
              {type:'people',id:'51',attributes:{name:'Creator One'}},{type:'people',id:'52',attributes:{name:'Unrelated'}}]})
        }
        assert.equal(url,'https://api.mangaupdates.com/v1/series/12345678901')
        return json({...mu,url:'https://wrong.example/series/abc'})
    }})
    const ki=await api.readReadingProviderRecord({provider:'KITSU',externalId:'54597'})
    assert.deepEqual(ki.candidate.creators,[{name:'Creator One',role:'Story & Art'}])
    const page=require('../services/readingPage').detail(ki.candidate)
    assert.equal(page.description,linked.attributes.synopsis)
    assert.equal(page.coverImage.large,linked.attributes.posterImage.large)
    assert.equal(page.bannerImage,linked.attributes.coverImage.original)
    assert.equal(page.averageScore,82.5)
    assert.equal(page.chapters,37)
    assert.equal(page.startDate.year,2023)
    const mangaupdates=await api.readReadingProviderRecord({provider:'MANGAUPDATES',externalId:'12345678901'})
    assert.equal(mangaupdates.candidate.attribution.url,'https://api.mangaupdates.com/v1/series/12345678901')
    const wrong=createReadingProviderLookup({fetcher:async()=>json({data:novel})})
    assert.equal((await wrong.readReadingProviderRecord({provider:'KITSU',externalId:'54597'})).state,'unavailable')
})
test('MangaUpdates regional types describe comics without admitting unknown formats or prose',async()=>{
    const types=['Thai','Indonesian','Novel','Artbook','Unknown Region']
    const api=createReadingProviderLookup({fetcher:async()=>json({
        total_hits:types.length,results:types.map((type,index)=>({record:{...mu,series_id:100+index,type}})),
    })})
    const result=await api.lookupReadingProviders({title,providers:['MANGAUPDATES']})
    assert.equal(result.state,'candidates')
    assert.deepEqual(result.candidates.map(row=>[row.format,row.kind]),[
        ['Thai','WEBCOMIC'],['Indonesian','WEBCOMIC'],['Novel','BOOK'],['Artbook',null],['Unknown Region',null],
    ])
})
test('provider cooldown on 403/429 stops requests without losing healthy candidates',async()=>{
    let now=10000,k=0,m=0
    const api=createReadingProviderLookup({clock:()=>now,fetcher:async url=>{
        if(url.startsWith('https://kitsu.io'))return ++k===1?new Response('',{status:429,headers:{'Retry-After':'120'}}):json({data:[comic]})
        return ++m===1?json({results:[{record:mu}]}):new Response('',{status:403})
    }})
    const first=await api.lookupReadingProviders({title,providers:selected})
    assert.equal(first.state,'partial')
    assert.equal(first.candidates[0].provider,'MANGAUPDATES')
    assert.equal(first.providers[0].retryAfter,120)
    now+=4000
    assert.deepEqual((await api.lookupReadingProviders({title:'Second title',providers:selected})).providers.map(r=>r.state),['rate_limited','blocked'])
    assert.deepEqual([k,m],[1,2])
    assert.equal((await api.readReadingProviderRecord({provider:'MANGAUPDATES',externalId:'12345678901'})).state,'blocked')
    now+=120000
    assert.equal((await api.lookupReadingProviders({title:'Third title',providers:selected})).state,'partial')
    assert.deepEqual([k,m],[2,2])
})
test('cache coalesces searches and distinguishes successful empty results from bad replies',async()=>{
    let now=4000,hits=0
    const api=createReadingProviderLookup({clock:()=>now,fetcher:async()=>{
        hits++;return hits<=2?json({results:[]}):new Response('<html>blocked</html>',{headers:{'content-type':'text/html'}})
    }})
    const input={title,providers:['MANGAUPDATES']}
    const both=await Promise.all([api.lookupReadingProviders(input),api.lookupReadingProviders(input)])
    assert.equal(both[0].state,'unmatched');assert.equal(both[1].state,'unmatched');assert.equal(hits,1)
    assert.equal((await api.lookupReadingProviders(input)).providers[0].cached,true)
    assert.equal((await api.lookupReadingProviders({title:'Other title',providers:['MANGAUPDATES']})).providers[0].state,'cooldown')
    now+=305000
    assert.equal((await api.lookupReadingProviders(input)).state,'unmatched')
    now+=305000
    assert.equal((await api.lookupReadingProviders(input)).state,'unavailable')
    assert.equal(hits,3)
})
test('invalid requests never fetch; oversized responses do not become successful no-match',async()=>{
    let attempts=0
    const api=createReadingProviderLookup({fetcher:async()=>{attempts++;return json({junk:'x'.repeat(750001)})}})
    for(const input of [{title:'https://reader.example/x',providers:selected},{title:'www.reader.example/x',providers:selected},{title:'ｈｔｔｐｓ：／／reader.example/x',providers:selected},{title:'reader.example/private-slug',providers:selected},
      {title,providers:selected,resumeChapter:'9'},{title},{title,providers:['toString']},{title,providers:['KITSU','KITSU']}]) {
        await assert.rejects(api.lookupReadingProviders(input),{code:'invalid_input'})
    }
    await assert.rejects(api.readReadingProviderRecord({provider:'KITSU',externalId:'../../users'}),{code:'invalid_input'})
    await assert.rejects(api.readReadingProviderRecord({provider:'KITSU',externalId:9007199254740992}),{code:'invalid_input'})
    assert.equal(attempts,0)
    assert.equal((await api.lookupReadingProviders({title,providers:['KITSU']})).state,'unavailable')
    assert.equal(attempts,1)
})

test('staged lookup settles title matches, combines alternate matches, and advances past incomplete searches',async t=>{
    const Connector=require('../providers/readingCatalog')
    const Cooldown=require('../models/readingProviderCooldown')
    const Providers=require('../services/readingBatchProviders')
    const Resolution=require('../services/readingResolution')
    const saved=process.env.OMNILIST_READING_BATCH_PROVIDERS
    process.env.OMNILIST_READING_BATCH_PROVIDERS='KITSU,MANGAUPDATES'
    t.after(()=>{if(saved===undefined) delete process.env.OMNILIST_READING_BATCH_PROVIDERS
        else process.env.OMNILIST_READING_BATCH_PROVIDERS=saved})
    t.mock.method(Cooldown,'findOne',()=>({lean:async()=>null}))
    const row=(id,name)=>({id:String(id),type:'manga',attributes:{canonicalTitle:name,subtype:'manga'}})
    const calls=[]
    let now=10_000
    const api=createReadingProviderLookup({clock:()=>now+=4_000,fetcher:async(input,options)=>{
        const url=new URL(input)
        if(url.hostname==='kitsu.io') {
            const name=url.searchParams.get('filter[text]')
            calls.push([name,'KITSU'])
            if(name==='Reader Heading') {
                const linked=row(41,'Catalog Heading'), prose=row(42,'Prose Heading')
                linked.attributes.abbreviatedTitles=['Hidden Garden']
                prose.attributes.abbreviatedTitles=['Hidden Garden']
                prose.attributes.subtype='novel'
                return json({data:[linked,prose,row(44,'Reader Heading Extra')]})
            }
            if(name==='Rival Edition') return json({data:[row(43,name)]})
            if(name==='Primary Comic') return json({meta:{count:6},data:[row(1,name)]})
            if(name==='Alternate One') return json({data:[row(2,name)]})
            if(name==='Alternate Two') return json({data:[row(3,name)]})
            if(name==='Fallback Comic'||name==='Incomplete Comic') return json({meta:{count:6},data:[row(4,'Another Comic')]})
            if(name==='Wide Conflict') return json({meta:{count:6},data:Array.from({length:6},(_,i)=>row(10+i,name))})
            return json({data:[]})
        }
        const {search}=JSON.parse(options.body)
        calls.push([search,'MANGAUPDATES'])
        return json({results:search==='Fallback Comic'?[{record:{...mu,title:search,type:'Manga'}}]:[]})
    }})
    t.mock.method(Connector,'lookupReadingProviders',api.lookupReadingProviders)
    const settle=async(title,aliases=[],existing=[])=>{
        calls.length=0
        const terms={title,aliases,creators:[],kind:'MANGA',rankMetadata:true,includeAllChoices:true}
        return Providers.fallback(terms,Resolution.termsFor(terms),{
            connectorIdentity:Resolution.connectorIdentity,compare:Resolution.compareCatalog,findExisting:async()=>existing,
        })
    }

    assert.equal((await settle('Primary Comic',['Unused Alternate'])).state,'single')
    assert.deepEqual(calls,[['Primary Comic','KITSU']])
    const prior={_id:'exemplar',kind:'MANHWA',identityRevision:4}
    const reused=await settle('Primary Comic',[],[prior])
    assert.equal(reused.item.existing._id,prior._id)
    assert.equal((await settle('Primary Comic',[],[{...prior,kind:'BOOK'}])).reason,'catalog-identity-conflict')
    assert.equal((await settle('Primary Comic',[],[prior,{...prior,_id:'another'}])).reason,'catalog-identity-conflict')
    const alternate=await settle('Unknown Primary',['Alternate One','Alternate Two'])
    assert.equal(alternate.state,'review')
    assert.deepEqual(alternate.items.map(item=>item.title),['Alternate One','Alternate Two'])
    assert.deepEqual(calls.map(([name])=>name),['Unknown Primary','Alternate One','Alternate Two'])
    // Search indexes may return a work only on a loose main-title query,
    // even though the two records share an exact *alternate* title.
    const crossover=await settle('Reader Heading',['Hidden Garden'])
    assert.equal(crossover.state,'single')
    assert.equal(crossover.item.externalId,'41')
    assert.deepEqual(calls,[['Reader Heading','KITSU'],['Hidden Garden','KITSU']])
    assert.equal((await settle('Reader Heading',['Hidden Gardens'])).state,'miss')
    const rivals=await settle('Reader Heading',['Hidden Garden','Rival Edition'])
    assert.equal(rivals.state,'review')
    assert.deepEqual(rivals.items.map(item=>item.externalId).sort(),['41','43'])
    assert.equal((await settle('Fallback Comic')).item.provider,'MANGAUPDATES')
    assert.deepEqual(calls.map(([,provider])=>provider),selected)
    assert.deepEqual(await settle('Incomplete Comic'),{state:'miss',reason:'incomplete',source:'connector'})
    assert.deepEqual(calls.map(([,provider])=>provider),selected)
    assert.equal((await settle('Wide Conflict')).items.length,6)
    assert.deepEqual((await settle('Empty Comic')).confirmedEmptyProviders,selected)
})

test('bounded details do not decide by rank or accept a fuzzy or novel detail',async t=>{
    const Connector=require('../providers/readingCatalog')
    const Cooldown=require('../models/readingProviderCooldown')
    const Providers=require('../services/readingBatchProviders')
    const Resolution=require('../services/readingResolution')
    for(const [key,value] of Object.entries({OMNILIST_READING_BATCH_PROVIDERS:'MANGAUPDATES',
        OMNILIST_READING_BATCH_MANGAUPDATES_DETAILS:'1',OMNILIST_READING_BATCH_ANILIST_AUTHORIZED:'0'})){
        const old=process.env[key]
        process.env[key]=value
        t.after(()=>{if(old===undefined) delete process.env[key];else process.env[key]=old})
    }
    const five=new Map(['1','2','3','4','5'].map(id=>[id,['day','night']]))
    assert.deepEqual(Providers.detailIds(five),[])
    five.set('3',['day'])
    assert.deepEqual(Providers.detailIds(five),['1','2','4','5'])
    t.mock.method(Cooldown,'findOne',()=>({lean:async()=>null}))
    const terms={title:'Garden Notes',kind:'MANGA',rankMetadata:true,aliases:[],creators:[]}
    const item=id=>({externalId:id,kind:'MANHWA',provider:'MANGAUPDATES',title:'Press Edition '+id,
        attribution:{url:'https://api.mangaupdates.com/v1/series/'+id}})
    let lookups=0, lookup, reads=[]
    t.mock.method(Connector,'lookupReadingProviders',async()=>{
        lookups++
        return {state:'candidates',candidates:['1','2','3','4'].map(item)}
    })
    t.mock.method(Connector,'readReadingProviderRecord',async({externalId:id})=>{
        reads.push(id)
        if(reads.length===2) return {state:'cooldown',retryAfter:3}
        const candidate={...item(id),aliases:[{title:id==='1'?'Garden Notes II':'Garden Notes'}]}
        if(id==='4')candidate.kind='BOOK'
        return {state:'candidate',candidate}
    })
    const settle=()=>Providers.fallback(terms,Resolution.termsFor(terms),{
        connectorIdentity:Resolution.connectorIdentity,compare:Resolution.compareCatalog,findExisting:async()=>[],
    },{lookup,checkpoint:async v=>{lookup=structuredClone(v)}})
    assert.equal((await settle()).reason,'cooldown')
    const result=await settle()
    assert.equal(result.state,'review')
    assert.deepEqual(result.items.map(x=>x.externalId),['2','3'])
    assert.equal(lookups,1)
    assert.deepEqual(reads,['1','2','2','3','4'])
})
