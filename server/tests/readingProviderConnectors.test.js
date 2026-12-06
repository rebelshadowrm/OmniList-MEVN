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
    const linked={...comic,relationships:{staff:{data:[{type:'mangaStaff',id:'1'}]}}}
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
    const mangaupdates=await api.readReadingProviderRecord({provider:'MANGAUPDATES',externalId:'12345678901'})
    assert.equal(mangaupdates.candidate.attribution.url,'https://api.mangaupdates.com/v1/series/12345678901')
    const wrong=createReadingProviderLookup({fetcher:async()=>json({data:novel})})
    assert.equal((await wrong.readReadingProviderRecord({provider:'KITSU',externalId:'54597'})).state,'unavailable')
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
