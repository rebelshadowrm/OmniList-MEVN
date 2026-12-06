import assert from 'node:assert/strict';
import test from 'node:test';
import {readingLookupKey,readingLookupTerms,reviewReadingLookup} from '../extension/core/reading-lookup.js';

test('batches only distinct safe titles and preserves non-Latin combining marks', () => {
  assert.notEqual(readingLookupKey('\u0e01\u0e35'),readingLookupKey('\u0e01'));
  assert.deepEqual(readingLookupTerms('A Reader',['A reader','https://private.invalid/series','private.invalid/chapter-4',
    'password=bad','Published alias','Another title','Name four','Name five','Name six']),
    ['A Reader','Published alias','Another title','Name four','Name five']);
});

test('a missed translated title is recovered by an alias without calling an external provider', async () => {
  const queries=[];
  const result=await reviewReadingLookup({title:'Translated title',aliases:['Original title','Other alias'],lookupLocal:async term=>{
    queries.push(term);
    const matches=term==='Translated title'?[]:[{id:'same-edition',title:'Original title',aliases:[{title:'Other alias'}],kind:'MANGA'}];
    return {outcome:matches.length?'candidates':'unmatched',matches};
  }});
  assert.deepEqual(queries,['Translated title','Original title','Other alias']);
  assert.equal(result.state,'candidate');
  assert.equal(result.matches.length,1);
});

test('an authorized MANGA search counts compatible identities, excludes prose when visual medium is known, and keeps collisions', async () => {
  const same='Wind Breaker';
  const stages=[];
  const candidates=[
    {provider:'ANILIST',externalId:'135083',title:same,kind:'MANGA'},
    {provider:'ANILIST',externalId:'86099',title:same,kind:'MANHWA'},
    {provider:'ANILIST',externalId:'3',title:same,kind:'BOOK'}];
  const outcome=await reviewReadingLookup({title:same,lookupPrimary:async()=>({state:'candidates',candidates}),
    lookupLocal:async()=>{stages.push('local');return {outcome:'unmatched',matches:[]};}});
  assert.equal(outcome.state,'review');
  assert.deepEqual(outcome.matches.map(row=>row.externalId),['135083','86099']);
  assert.deepEqual(stages,['local']);
  const withSource=await reviewReadingLookup({title:same,sourceKind:'MANHWA',lookupPrimary:async()=>({state:'candidates',candidates}),
    lookupLocal:async()=>({outcome:'unmatched',matches:[]})});
  assert.deepEqual(withSource.matches.map(row=>row.externalId),['86099']);
});

test('rate-limit status is separate from a miss and a no-hit fallback requires a caller', async () => {
  const calls=[];
  const input={title:'A legitimate title',lookupLocal:async()=>({outcome:'unmatched',matches:[]})};
  const result=await reviewReadingLookup({...input,lookupPrimary:async()=>({state:'rate_limited'}),lookupFallback:async term=>{
    calls.push(term);return {state:'unmatched',candidates:[]};
  }});
  assert.equal(result.state,'partial');
  assert.deepEqual(calls,['A legitimate title']);
  assert.equal((await reviewReadingLookup(input)).stages.some(row=>row.stage==='fallback'),false);
});

test('all browser lookup stages count comics after explicit one-shot and medium filtering', async () => {
  const title='Fixture Series';
  const serial={id:'serial',title,kind:'MANHWA',totalChapters:1};
  const primary=await reviewReadingLookup({title,lookupPrimary:async()=>({state:'candidates',candidates:[
    {provider:'ANILIST',externalId:'1',title,kind:'MANGA',format:'ONE_SHOT'},
    {provider:'ANILIST',externalId:'2',title,kind:'BOOK',format:'NOVEL'}, serial]}),
    lookupLocal:async()=>({outcome:'unmatched',matches:[]})});
  assert.deepEqual(primary.matches,[serial]);
  assert.equal(primary.stages.at(-1).count,1);
  const fallback=await reviewReadingLookup({title,lookupLocal:async()=>({outcome:'candidates',matches:[
    {id:'local-one-shot',title,kind:'MANGA',publication:{oneShot:true}}]}),
  lookupFallback:async()=>({state:'candidates',candidates:[
    {provider:'KITSU',externalId:'3',title,kind:'MANGA',format:'one-shot'},
    {provider:'MANGAUPDATES',externalId:'4',title,kind:'MANGA',format:'One Shot'},
    {...serial,id:'provider-serial',format:'Manhwa'}]})});
  assert.equal(fallback.state,'candidate');
  assert.equal(fallback.stages.find(row=>row.stage==='local').count,0);
  assert.equal(fallback.stages.at(-1).count,1);
});

test('a verified local result bypasses both provider tiers', async () => {
  const exact={id:'omnilist-id',title:'A Published Title',kind:'MANHWA'};
  const result=await reviewReadingLookup({title:exact.title,aliases:['Original title'],
    lookupLocal:async()=>({outcome:'exact',matches:[exact]}),lookupPrimary:async()=>assert.fail('primary'),
    lookupFallback:async()=>assert.fail('fallback')});
  assert.deepEqual(result.matches,[exact]);
});

test('a primary rate limit leaves later aliases unattempted and preserves a partial outcome', async () => {
  const calls=[];
  const result=await reviewReadingLookup({title:'A Published Work',aliases:['Another Name'],
    lookupPrimary:async title=>{calls.push(title);return {state:'rate_limited'};}});
  assert.deepEqual(calls,['A Published Work']);
  assert.equal(result.state,'partial');
  assert.equal(result.stages.at(-1).state,'not_attempted');
});

test('a single plausible local title stops before alternate titles or connectors', async () => {
  const title='The Prince of Ashes', alternate='Court Beyond the Northern Wall';
  const review=await reviewReadingLookup({title,aliases:[alternate],lookupLocal:async term=>({
    outcome:'candidates',matches:[{id:term===title?'first':'second',title:term,kind:'MANGA'}],
  })});
  assert.equal(review.state,'candidate');
  assert.equal(review.matches[0].id,'first');
  assert.equal(review.stages.length,1);
});

test('stable references are checked before titles and access failure stays distinct', async () => {
  const local=async()=>({outcome:'unmatched',matches:[]});
  const stable={id:'retained',title:'A different catalog alias',kind:'MANGA'};
  assert.deepEqual((await reviewReadingLookup({title:'Saved public title',lookupRetained:async()=>({outcome:'exact',matches:[stable]}),
    lookupLocal:async()=>assert.fail('unused')})).matches,[stable]);
  const unavailable=await reviewReadingLookup({title:'Saved public title',lookupRetained:async()=>({outcome:'access_failed'}),lookupLocal:local});
  assert.equal(unavailable.state,'partial');
  assert.equal(unavailable.stages[0].state,'access_failed');
  const miss=await reviewReadingLookup({title:'Saved public title',lookupRetained:async()=>({outcome:'unmatched'}),lookupLocal:local});
  assert.equal(miss.state,'unmatched');
});

test('unrelated fuzzy and wrong-medium main results fall through to a connector alternate title', async () => {
  const calls=[];
  const title='Public Reader Name', alternate='Original Comic Name';
  const result=await reviewReadingLookup({title,aliases:[alternate],lookupLocal:async term=>({
    outcome:'candidates',matches:[{id:'wrong',kind:'BOOK',title:term},{id:'unrelated',kind:'MANGA',title:term+' Also'}],
  }),lookupFallback:async term=>{
    calls.push(term);
    return {state:'candidates',candidates:term===alternate?[{provider:'KITSU',externalId:'2048',title:alternate,kind:'MANGA'}]:[]};
  }});
  assert.deepEqual(calls,[title,alternate]);
  assert.equal(result.state,'candidate');
  assert.equal(result.matches[0].externalId,'2048');
});

test('an incomplete catalog response never makes a sole visible candidate a clear match',async()=>{
  const title='An Indexed Title';
  const result=await reviewReadingLookup({title,lookupLocal:async()=>({truncated:true,outcome:'candidates',
    matches:[{id:'first',kind:'MANGA',title}]}),lookupFallback:async()=>assert.fail('incomplete response is not a miss')});
  assert.equal(result.state,'partial');
});

test('existing explicit adaptation alias selects the corresponding named comic edition',async()=>{
  const title='Storm Harbor';
  const comic=title+' THE COMIC';
  const queries=[];
  const get=async term=>{
    queries.push(term);
    return {outcome:'candidates',matches:[term===comic?
      {id:'edition',title:'The Harbor Awakens',aliases:[comic],kind:'MANGA'}:
      {id:'rival',title,kind:'MANGA'}]};
  };
  const named=await reviewReadingLookup({title,aliases:['Other title',comic],lookupLocal:get});
  assert.deepEqual(queries,[comic]);
  assert.equal(named.matches[0].id,'edition');
  const simple=await reviewReadingLookup({title,lookupLocal:get});
  assert.equal(simple.matches[0].id,'rival');
  const wrongScope=await reviewReadingLookup({title,aliases:[comic],lookupLocal:async()=>({
    outcome:'candidates',matches:[{id:'rival',title,kind:'MANGA'}],
  })});
  assert.equal(wrongScope.state,'unmatched');
});
