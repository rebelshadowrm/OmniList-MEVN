import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {accountKey} from '../extension/core/account-scope.js';
import {advanceReadingMatches,parseReadingPosition,parseSeriesPage,previewReadingMatches,
  previewVerifiedReading,readingCandidates} from '../extension/core/reading-review.js';
import {accountWorks,readReadingShelf,readingReview} from '../extension/core/linked-reading.js';
import {put} from '../extension/core/db.js';
import {chapterLabel} from '../extension/core/mangak-migration.js';
import {reviewEvidence} from '../extension/core/reading-assistance.js';
import {readerPosition} from '../extension/core/reader-position.js';
import {browserArchive} from '../extension/core/archive.js';

const site=process.env.OMNILIST_WEBSITE_SOURCE;
const short='https://mangak.io/glass-hill/chapter-23';
const custom='https://mangak.io/manga/quiet-sea/chapter-12.5';
const tagged='https://mangak.io/titles/ABcd1234-paper-kite/Gx4hYz21-chapter-9';
const land='https://mangak.io/distant-cloud';
const legacy='https://mangabuddy.com/frost-flower/chapter-14';
const catalog='https://anilist.co/manga/789/Catalog-Only';
const windows=[{id:2,type:'normal',incognito:false}];
const tabs=urls=>urls.map((url,index)=>({url,id:index+10,index,groupId:-1,windowId:2,active:false,pinned:false,
  incognito:false,status:'complete',title:'Tab title is not public metadata'}));
const rule={kind:'reading',origin:'https://mangak.io',host:'mangak.io',source:'MangaK',path:'^/manga/([^/]+)/chapter-([^/]+)/?$'};

test('reader scan accepts redirect IDs, short and custom MangaK and legacy chapters without treating landing or catalog pages as chapters',async()=>{
  const parsed=parseReadingPosition(tagged,[rule]);
  assert.equal(parsed.recipe.series,'ABcd1234-paper-kite');
  assert.equal(parsed.parsed.title,'Paper Kite');
  assert.equal(chapterLabel(tagged,parsed.chapter),'9');
  assert.equal(chapterLabel('https://mangak.io/paper-kite/vol-1-chapter-18-finding-a-new-place',
    'vol-1-chapter-18-finding-a-new-place'),'18');
  assert.equal(chapterLabel('https://mangak.io/paper-kite/chapter-13-5','13-5'),'13-5');
  assert.ok(readerPosition(tagged,parsed.chapter,parsed.recipe));
  assert.ok(!readerPosition(tagged.replace('ABcd','abcd'),parsed.chapter,parsed.recipe));
  assert.ok(!readerPosition(tagged.replace('Gx4h','gx4h'),parsed.chapter,parsed.recipe));
  for(const url of [short,custom,legacy]) assert.ok(parseReadingPosition(url,[rule]).value.startsWith('https://mangak.io/'));
  for(const url of [land,tagged.split('/Gx')[0],catalog,'https://mangak.io/account','https://mangak.io/home']) {
    assert.equal(parseReadingPosition(url,[rule]),undefined);
  }
  for(const url of [catalog,short,'https://mangak.io/settings','https://mangak.io/home',land+'?token=hidden']) {
    assert.equal(parseSeriesPage(url),undefined);
  }
  const archive=browserArchive(tabs([short,custom,tagged,land,short.split('/chapter')[0],legacy,catalog,
    'https://mangak.io/unsupported/path/12']),[],windows,{},'fresh');
  const scan={};
  const rows=await readingCandidates('test',archive,[],{entries:[],sources:[],edits:[],rules:[rule],scan});
  assert.deepEqual(scan,{chapters:4,series:2,unsupported:1});
  assert.equal(rows.filter(r=>r.seriesOnly).length,1);
  assert.equal(rows.length,5);
  assert.doesNotMatch(JSON.stringify(rows),/Tab title is not public metadata|anilist\.co/);
});

test('multiple redirected chapters keep exact tokens, a series is never a Resume link, and ties stay open',async()=>{
  const next=tagged.replace('Gx4hYz21-chapter-9','JhH2pL2M-chapter-10');
  const root=tagged.split('/Gx')[0];
  const read=urls=>readingCandidates('test',browserArchive(tabs(urls),[],windows,{},'fresh'),[],
    {entries:[],sources:[],edits:[],rules:[rule]});
  const rows=await read([tagged,next,root]);
  assert.equal(rows.length,1);
  assert.equal(rows[0].url,next);
  assert.equal(rows[0].chapter,'JhH2pL2M-chapter-10');
  assert.equal(rows[0].positions,2);
  assert.equal((await read([tagged,tagged.replace('Gx4hYz21','Gb3hrJ20')]))[0].state,'held');
  const landing=(await read([root]))[0];
  const reviewed=reviewEvidence(landing.capture);
  assert.equal(reviewed.url,undefined);
  assert.equal(reviewed.seriesOnly,true);
  assert.equal(reviewed.seriesUrl,root);
  assert.equal(reviewEvidence({...landing.capture,source:{...landing.capture.source,series:'other'}}).seriesOnly,undefined);
});

test('captures without account edits never become sync failures',async()=>{
  await put('entries',{kind:'reading',id:'local-only',references:[{url:short}],title:'Glass Hill'});
  const result=await readingReview('example',{works:[]},[]);
  assert.equal(result.captures,1);
  assert.equal(result.pending,0);
  assert.deepEqual(result.queue,[]);
});

test('unseeded Website accepts explicit chapter and series imports, returns real pages and exact links in a fresh view',
  {skip:!site,timeout:120000},async t=>{
    const req=createRequire(join(site,'package.json'));
    const {withSite}=req('./server/tests/fixtures/recoverySite.cjs');
    const {seedReading}=req('./server/tests/fixtures/accountReading.cjs');
    const session={},local={};
    const storage=mem=>({get:async()=>structuredClone(mem),set:async v=>Object.assign(mem,structuredClone(v))});
    const original=globalThis.chrome;
    const live=tabs([short,custom,tagged,legacy,land,catalog]);
    globalThis.chrome={runtime:{getURL:p=>'chrome-extension://fixture/'+p},tabs:{query:async()=>structuredClone(live),
      remove:async()=>assert.fail('Import closed a tab')},storage:{session:storage(session),local:storage(local)},
      windows:{getAll:async()=>windows},tabGroups:{query:async()=>[]}};
    t.after(()=>{globalThis.chrome=original;});
    await withSite(async({account,getOrigin,calls})=>{
      const me=await account('unseeded-reader');
      const connection={origin:getOrigin(),userId:me.owner,token:me.browser};
      const owner=accountKey(connection);
      await put('settings',{id:'preferences',rules:[{...rule,owner}]});
      await put('entries',{id:'previous',kind:'reading',title:'Archive Only',references:[{url:'https://mangak.io/archive-only/chapter-2'}],account:{key:owner}});
      const real=globalThis.fetch;
      t.mock.method(globalThis,'fetch',async(url,opts)=>{
        assert.equal(new URL(url).origin,getOrigin());
        assert.doesNotMatch(opts.body??'',/anilist\.co|Tab title is not public metadata/);
        return real(url,opts);
      });
      const scan=()=>previewReadingMatches(connection,{includeEarlier:false});
      const preview=await scan();
      assert.deepEqual(preview.scan,{includeEarlier:false,lookupMangaK:false,chapters:4,series:1,unsupported:0});
      const fresh=preview.rows.filter(v=>v.state==='unmatched');
      assert.equal(fresh.length,4,JSON.stringify(preview));
      const series=preview.rows.filter(v=>v.state==='series');
      assert.equal(series.length,1);
      assert.equal(preview.rows.length,5);
      assert.equal((await readReadingShelf(connection)).length,0);
      const save=async(mode,selection)=>{
        const run=extra=>advanceReadingMatches(connection,{token:preview.token,mode,...extra});
        let reply=await run({selection});
        for(let i=0;reply.task&&i<12;i++) reply=await run({});
        assert.ok(!reply.task);
        return reply;
      };
      await assert.rejects(save('create',[]));
      await assert.rejects(save('create',[series[0].sourceKey]));
      await assert.rejects(save('create',undefined));
      let result=await save('create',fresh.slice(0,1).map(v=>v.sourceKey));
      assert.equal(result.rows.filter(r=>r.state==='saved').length,1,JSON.stringify(result));
      assert.equal((await readReadingShelf(connection)).length,1);
      result=await save('create',fresh.slice(1).map(v=>v.sourceKey));
      assert.equal(result.rows.filter(r=>r.state==='saved').length,4,JSON.stringify(result));
      result=await save('plan',[series[0].sourceKey]);
      assert.equal(result.rows.filter(r=>r.state==='saved'&&r.mediaId).length,5,JSON.stringify(result));
      await assert.rejects(previewVerifiedReading(connection,preview.token),/No verified/);
      const shelf=await readReadingShelf(connection);
      assert.equal(shelf.length,5);
      assert.equal(shelf.every(r=>r.path&&r.mediaId),true);
      const rebuilt=accountWorks(shelf);
      assert.deepEqual(new Set(rebuilt.map(w=>w.resume?.url).filter(Boolean)),new Set([short,custom,tagged,legacy.replace('mangabuddy.com','mangak.io')]));
      assert.equal(rebuilt.find(w=>w.title==='Distant Cloud').resume,null);
      assert.equal(rebuilt.find(w=>w.title==='Distant Cloud').status,'planning');
      assert.equal((await scan()).rows.filter(r=>['series','unmatched'].includes(r.state)).length,0);
      assert.equal((await readReadingShelf(connection)).length,5);
      const extended=await previewReadingMatches(connection,{includeEarlier:true});
      assert.equal(extended.rows.filter(r=>r.title==='Archive Only').length,1);
      assert.equal(calls.length,0);
      await seedReading(me.owner,[{title:'Still Morning',status:'reading',rating:9}]);
      live.push(...tabs(['https://mangak.io/still-morning']).map(t=>({...t,id:99,index:99})));
      const last=await scan();
      const landing=last.rows.find(r=>r.title==='Still Morning');
      let step=await advanceReadingMatches(connection,{token:last.token,mode:'plan',selection:[landing.sourceKey]});
      while(step.task) step=await advanceReadingMatches(connection,{token:last.token,mode:'plan'});
      const after=await readReadingShelf(connection);
      assert.equal(after.length,6);
      assert.equal(after.find(r=>r.title==='Still Morning').status,'reading');
      live.push({...tabs([land+'/chapter-6'])[0],id:101,index:101});
      const addChapter=await scan();
      const exact=addChapter.rows.find(r=>r.title==='Distant Cloud');
      assert.equal(exact.state,'unmatched',JSON.stringify(exact));
      let add=await advanceReadingMatches(connection,{token:addChapter.token,mode:'create',selection:[exact.sourceKey]});
      while(add.task) add=await advanceReadingMatches(connection,{token:addChapter.token,mode:'create'});
      const current=accountWorks(await readReadingShelf(connection));
      assert.equal(current.length,6);
      assert.equal(current.find(w=>w.title==='Distant Cloud').resume.url,land+'/chapter-6');
      const city='https://manhuaus.com/manga/hidden-city/chapter-333/';
      live.push({...tabs([city])[0],id:102,index:102});
      const cityScan=await scan();
      const cityRow=cityScan.rows.find(r=>r.title==='Hidden City');
      assert.equal(cityRow.state,'unmatched');
      let savedCity=await advanceReadingMatches(connection,{token:cityScan.token,mode:'create',selection:[cityRow.sourceKey]});
      while(savedCity.task) savedCity=await advanceReadingMatches(connection,{token:cityScan.token,mode:'create'});
      const resultCity=accountWorks(await readReadingShelf(connection)).find(w=>w.title==='Hidden City');
      assert.equal(resultCity.resume.url,city);
      assert.equal(resultCity.resume.chapter,'333');
      assert.equal(resultCity.status,'reading');
      assert.equal(calls.length,0);
    });
  });

test('automatic submission and result polling progress independently through a stalled acknowledgement',async t=>{
  const {automaticReadingStep}=await import('../extension/core/reading-import.js');
  const {recognizedTabs}=await import('../extension/core/automatic-linking.js');
  const connection={origin:'https://example.org',userId:'f'.repeat(24),token:'test'};
  const {reading}=recognizedTabs(tabs(Array.from({length:101},(_,i)=>
    'https://mangak.io/fixture-'+i+'/chapter-1')),[],'reading');
  const accepted=[],finish=Promise.withResolvers(),history=Promise.withResolvers();
  let listening=false;
  const answer=body=>Response.json(body);
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const {pathname,searchParams}=new URL(url);
    if(pathname.endsWith('/library')) return answer({ownerId:connection.userId,rows:[],accountList:true});
    if(pathname.endsWith('/reading-batches')) {
      const body=JSON.parse(options.body);
      const {batchNumber,totalEntries,totalBatches,importId,captures}=body;
      assert.equal(importId,reading.id);
      assert.equal(totalEntries,101);
      assert.equal(totalBatches,3);
      assert.equal(batchNumber,accepted.length+1);
      assert.equal(captures[0].status,'reading');
      const batchId=String(batchNumber).padStart(24,'0');
      accepted.push({batchNumber,batchId,captures});
      if(batchNumber===3) await finish.promise;
      return answer({importId,totalEntries,totalBatches,batchNumber,batchId,total:captures.length,
        acceptedThrough:Math.min(batchNumber*50,totalEntries)});
    }
    if(pathname.includes('/imports/')) {
      assert.equal(searchParams.get('summary'),'1');
      listening=true;
      await history.promise;
      return answer({ownerId:connection.userId,importId:reading.id,totalEntries:101,totalBatches:3,
        batches:accepted.map(({batchNumber,batchId})=>({batchNumber,batchId,resultVersion:batchNumber===2?1:0}))});
    }
    if(pathname.endsWith('/'+accepted[1]?.batchId)) {
      const {batchId,captures}=accepted[1];
      return answer({batchId,batchNumber:2,importId:reading.id,resultVersion:1,outcomes:captures.map(({sourceKey},i)=>
        i?{sourceKey,state:'queued'}:{sourceKey,state:'review',ticket:true,conflictId:batchId+':'+sourceKey})});
    }
    throw Error('Unexpected request '+pathname);
  });
  async function until(condition) {
    for(let n=0;n<200;n++) {
      const state=await automaticReadingStep(connection,reading);
      if (condition(state)) return state;
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    assert.fail('import stopped responding');
  }
  try {
    await until(()=>listening&&accepted.length===3);
    history.resolve();
    const partial=await until(state=>state.batches?.received===1);
    assert.equal(partial.batches.sent,2);
    assert.deepEqual(partial.decisions,[accepted[1].captures[0].sourceKey]);
    finish.resolve();
    const submitted=await until(state=>state.batches?.sent===3);
    assert.equal(submitted.batches.remaining,100);
    assert.equal(submitted.complete,false);
  } finally {history.resolve();finish.resolve();}
});
