const {test} = require('node:test')
const assert = require('node:assert/strict')
const {createAdaptiveReadingLookup} = require('../services/adaptiveReadingLookup')
const {TITLE,createFixtureAdapters,pilotRequest,createAdaptiveFixtureServer} = require('./fixtures/adaptiveReadingPilot')

test('adaptive provider order, exact publisher ID, alternate title, ambiguity and dedup are auditable', async()=>{
    const events=[]
    const {resolveReadingBatch:run}=createAdaptiveReadingLookup(createFixtureAdapters(events))
    const result=await run(pilotRequest())
    const rows=new Map(result.items.map(item=>[item.key,item]))
    const summary={linked:'linked',publisher:'exact',primary:'candidate','duplicate-title':'candidate',fallback:'candidate',
        alias:'candidate','same-author':'ambiguous','duplicate-record':'candidate',private:'private_pending',blocked:'unavailable'}
    assert.deepEqual(Object.fromEntries(result.items.map(({key,state})=>[key,state])),summary)
    assert.equal(rows.get('primary').candidates[0].provider,'ANILIST')
    assert.equal(rows.get('fallback').candidates[0].provider,'KITSU')
    assert.equal(rows.get('alias').candidates[0].externalId,'6004')
    assert.equal(rows.get('same-author').candidates.filter(row=>row.format==='ONE_SHOT').length,2)
    assert.equal(rows.get('duplicate-record').candidates.length,1,'same provider ID deduped, different IDs preserved')
    assert.equal(rows.get('publisher').evidence,'publisher_id')
    assert.equal(result.metrics.linked,1)
    assert.equal(result.metrics.localExact,1)
    assert.equal(result.metrics.privateHeld,1)
    assert.equal(result.metrics.deduplicated,1)
    assert.equal(result.metrics.aliasProbes,1)
    assert.equal(result.metrics.providerErrors,2)
    assert.equal(events.filter(row=>row.title===TITLE.primary).length,1,'no fallback after unambiguous primary candidate')
    assert.equal(events.findIndex(row=>row.title===TITLE.fallback&&row.provider==='ANILIST') <
        events.findIndex(row=>row.title===TITLE.fallback&&row.provider==='KITSU'),true)
    assert.equal(events.some(row=>row.title===TITLE.private),false)
    assert.equal(events.some(row=>row.title==='Fixture Already Linked'),false)

    const successes=pilotRequest()
    successes.items=successes.items.filter(item=>item.key!=='blocked')
    const warm=await run(successes)
    assert.equal(warm.metrics.primaryCalls,0)
    assert.equal(warm.metrics.fallbackCalls,0)
    assert.ok(warm.metrics.cacheHits>0)
    assert.equal(warm.metrics.privateHeld,1,'warm cache never bypasses the explicit privacy decision')
    const explicit=await run({items:[{key:'private',title:TITLE.private,privateSource:true}],externalTitlesApproved:true})
    assert.equal(explicit.metrics.privateHeld,0)
    assert.equal(explicit.metrics.primaryCalls,1)
    assert.equal(explicit.items[0].state,'unmatched')
})

test('bounded request and per-row alias probes preserve a limit separate from no match',async()=>{
    const events=[]
    const {resolveReadingBatch:run}=createAdaptiveReadingLookup({...createFixtureAdapters(events),maxItems:3,maxQueries:3})
    const input={items:[
        {key:'one',title:'Fixture Other One',aliases:['Fixture Alias One','Fixture Alias Two','Fixture Alias Three']},
        {key:'two',title:'Fixture Other Two',aliases:['Fixture Alias Another']},
    ]}
    const result=await run(input)
    assert.equal(result.metrics.primaryCalls,2)
    assert.equal(result.metrics.fallbackCalls,1)
    assert.equal(result.metrics.aliasProbes,0)
    assert.ok(result.metrics.limits>=2)
    assert.deepEqual(result.items.map(item=>item.state),['limit','limit'])
    assert.equal(events.some(event=>event.title?.includes('Alias')),false)
    for (const malformed of [
        {items:[{key:'raw',title:'https://reader.example.test/reading'}]},
        {items:[{key:'raw',title:'Title',progress:9}]},
        {items:[{key:'raw',title:'Title',aliases:['reader.example.test/a']}]},
        {items:[{key:'raw',title:'Title',publisherRef:{provider:'WEBTOON',externalId:'bad/id'}}]},
        {items:[{key:'raw',title:'Title',publisherRef:{provider:'KITSU',externalId:'44'}}]},
        {items:[{key:'raw',title:'Title'},{key:'raw',title:'Title 2'}]},
    ]) await assert.rejects(()=>run(malformed),error=>error.status===400)
    const {resolveReadingBatch:limitedAliases}=createAdaptiveReadingLookup({...createFixtureAdapters(events),maxQueries:18})
    assert.equal((await limitedAliases({items:[input.items[0]]})).metrics.aliasProbes,4,
        'two distinct aliases times two adapter stages, not unlimited pages')
    assert.equal(events.some(event=>event.title==='Fixture Alias Three'),false)
})

test('one authenticated local batch call exercises the same resolver without DB or any outside network',async()=>{
    const fixture=await createAdaptiveFixtureServer()
    try {
        const path=fixture.origin+'/api/companion/v1/reading-lookup-fixture'
        const post=(body,authorization)=>fetch(path,{method:'POST',headers:{'Content-Type':'application/json',...(authorization&&{Authorization:authorization})},body:JSON.stringify(body)})
        assert.equal((await post(pilotRequest())).status,401)
        assert.deepEqual(fixture.events,[])
        const response=await post(pilotRequest(),'Bearer '+fixture.accountToken)
        assert.equal(response.status,200)
        assert.equal(response.headers.get('cache-control'),'private, no-store')
        const payload=await response.json()
        assert.equal(payload.items.length,10)
        assert.ok(fixture.events.every(event=>Object.keys(event).every(key=>['provider','title','reference'].includes(key))))
        assert.equal((await post({items:[{key:'invalid',title:'Fixture',sourceUrl:'https://example.test'}]},'Bearer '+fixture.accountToken)).status,400)
    } finally { await fixture.close() }
})
