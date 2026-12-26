import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import {get,put} from '../extension/core/db.js';
import {advanceReadingJob,beginReadingJob,readReadingJob,furthestObservation} from '../extension/core/reading-batch.js';
import {accountOperation} from '../extension/core/linked-account.js';
import {WEBSITE_ORIGIN} from '../extension/core/website.js';
import {captureMangaKRoot,mangaKLocator,mangaKResume} from '../extension/core/mangak-migration.js';
import {readingPayloadParts} from '../extension/core/reading-transport.js';
import {recordedReaderPages} from './recorded-reader-pages.mjs';
import {createHash} from 'node:crypto';
import {adaptReaderInterval,defaultReaderPacing,parseReaderPacing,readReaderPacing,readerBackoffDue,readerPacingDue,readerWakeDelay} from '../extension/core/reader-pacing.js';

test('imports use the furthest comparable chapter, independent of order, without selecting between specials or tied routes',()=>{
  const position=(resumeChapter,suffix='')=>({resumeChapter,resumeUrl:'https://mangak.io/fixture/'+resumeChapter+suffix});
  const high=position('chapter-12.5','?page=2#panel');
  const rows=[position('chapter-9'),high,position('chapter-12'),{resumeChapter:null}];
  assert.equal(furthestObservation(rows),high);
  assert.equal(furthestObservation(rows.reverse()),high);
  assert.equal(furthestObservation([...rows,position('special')]),null);
  assert.equal(furthestObservation([...rows,position('chapter-12.5','?page=3')]),null);
  assert.equal(furthestObservation([...rows,position('s2-chapter-1')]),null);
});

const adaptiveTestPolicy=minimumIntervalMs=>parseReaderPacing({
  source:'https://mangak.io',approvalRef:'isolated-fixture',minimumIntervalMs,
  burstRequests:null,burstPauseMs:0,adaptive:{initialIntervalMs:minimumIntervalMs},
});

test('saved-work transport splits on row and observation limits without changing the source key or state',()=>{
  const sourceKey='a'.repeat(64);
  const resumeUrl='https://mangak.io/fixture/chapter-34?panel=1#resume';
  const observations=Array.from({length:51},(_,i)=>({
    resumeUrl:'https://mangak.io/fixture/chapter-'+i,resumeChapter:'chapter-'+i,
    observedAt:new Date(i*1000).toISOString(),
  }));
  const captures=[{sourceKey,title:'Fixture',source:{resumeUrl,observations},progress:{resumeChapter:'chapter-34'}},
    ...Array.from({length:1000},(_,i)=>({sourceKey:(i+1).toString(16).padStart(64,'0'),title:'Other '+i,source:{resumeUrl}}))];
  const parts=readingPayloadParts(captures,false);
  assert.deepEqual(parts.map(part=>part.captures.length),[1000,1,1]);
  assert.ok(parts.every(part=>part.savedWorkRevision===1&&part.allowProviders===false));
  const retained=parts.flatMap(part=>part.captures.filter(row=>row.sourceKey===sourceKey));
  assert.ok(retained.every(row=>row.source.resumeUrl===resumeUrl&&row.progress.resumeChapter==='chapter-34'));
  assert.deepEqual(retained.flatMap(row=>row.source.observations),observations);
});

test('raw replay consumes only exact recorded GETs and reports an exhausted cassette',()=>{
  const url='https://mangak.io/fixture';
  const body=Buffer.from('<title>Fixture alias 海</title>');
  const row={url,method:'GET',status:200,headers:[['content-type','text/html'],['set-cookie','discard']],
    body:body.toString('base64'),sha256:createHash('sha256').update(body).digest('hex')};
  const misses=[];
  const replay=recordedReaderPages([row],misses).get(url);
  assert.equal(replay({},'HEAD').status,409);
  assert.deepEqual(replay({},'GET'),{status:200,headers:{'content-type':'text/html'},body});
  assert.equal(replay({},'GET').headers['X-OmniList-Replay-Miss'],'1');
  assert.deepEqual(misses,[{url,method:'HEAD'},{url,method:'GET'}]);
  assert.throws(()=>recordedReaderPages([{...row,body:''}],[]).get(url)({},'GET'),/digest mismatch/);
});

test('adaptive reader interval separates server pressure from local persistence and worker lag',()=>{
  const pacing=adaptiveTestPolicy(100);
  const clean={headersMs:3,bodyMs:3,parseMs:1,persistMs:2,lagMs:1};
  assert.deepEqual(adaptReaderInterval(pacing,undefined,clean),
    {intervalMs:100,networkPressure:false,localPressure:false,localYieldMs:0});
  assert.deepEqual(adaptReaderInterval(pacing,100,{...clean,bodyMs:120}),
    {intervalMs:246,networkPressure:true,localPressure:false,localYieldMs:0});
  assert.deepEqual(adaptReaderInterval(pacing,100,{...clean,persistMs:80}),
    {intervalMs:100,networkPressure:false,localPressure:true,localYieldMs:0});
  assert.deepEqual(adaptReaderInterval(pacing,100,{...clean,lagMs:100}),
    {intervalMs:100,networkPressure:false,localPressure:true,localYieldMs:100});
  assert.equal(adaptReaderInterval(pacing,100,{...clean,transient:true}).intervalMs,150);
  assert.equal(readerPacingDue(pacing,6,1000,1001,20),1100);
});

test('awake adaptive worker uses actual due time below 30s without crossing a backoff',()=>{
  const scheduled={adaptive:true,selectedManifest:true};
  assert.equal(readerWakeDelay(27000,0,scheduled),27000);
  assert.equal(readerWakeDelay(30000,0,scheduled),30000);
  assert.equal(readerWakeDelay(60000,0,scheduled),undefined);
  assert.equal(readerWakeDelay(27000,0,{selectedManifest:true}),undefined);
  assert.equal(readerWakeDelay(100,0,scheduled),100);
  assert.equal(readerWakeDelay(100,105,scheduled),0);
  assert.equal(readerWakeDelay(100,0,{selectedManifest:true}),150);
});
test('MangaK policy can omit burst pauses without changing source Retry-After or production defaults',async ()=>{
  const approved={source:'https://mangak.io',approvalRef:'isolated-fixture',
    minimumIntervalMs:50,burstRequests:null,burstPauseMs:0};
  const now=Date.UTC(2026,11,6);
  assert.equal(await readReaderPacing(WEBSITE_ORIGIN),defaultReaderPacing);
  assert.equal(readerPacingDue(defaultReaderPacing,5,now,now+5),now+1800);
  assert.equal(readerPacingDue(defaultReaderPacing,6,now,now+5),now+60005);
  assert.equal(readerPacingDue(parseReaderPacing(approved),6,now,now+5),now+50);
  assert.equal(readerBackoffDue('120',now),now+120000);
  assert.equal(readerBackoffDue(new Date(now+180000).toUTCString(),now),now+180000);
  assert.equal(readerBackoffDue(null,now),now+60000);
  assert.throws(()=>parseReaderPacing({...approved,approvalRef:''}),/Invalid approved/);
  assert.throws(()=>parseReaderPacing({...approved,burstPauseMs:100}),/Invalid approved/);
});

test('MangaK conversion keeps chapter suffixes and refuses redirects away from a public series root',async t=>{
  const legacy='https://mangabuddy.com/older/chapter-12.5?panel=2#reader';
  assert.deepEqual(mangaKLocator(new URL(legacy)),{root:'https://mangak.io/older',legacy:true});
  assert.equal(mangaKResume(legacy,'https://mangak.io/current'),'https://mangak.io/current/chapter-12.5?panel=2#reader');
  assert.equal(mangaKResume(legacy,'https://mangak.io/current/chapter-11'),null);
  const originalChrome=globalThis.chrome;
  let watchers=0, granted=true;
  globalThis.chrome={permissions:{contains:async()=>granted},runtime:{getURL:()=> 'chrome-extension://fixture/'},
    webRequest:{onHeadersReceived:{addListener(){watchers++;},removeListener(){watchers--;}}}};
  t.after(()=>{globalThis.chrome=originalChrome;});
  const request=t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:302,headers:{Location:'https://elsewhere.example/redirect'}}));
  const root='https://mangak.io/older';
  assert.deepEqual(await captureMangaKRoot(root),{status:'unsafe-redirect'});
  assert.equal(request.mock.calls[0].arguments[1].method,'GET');
  assert.equal(request.mock.calls[0].arguments[1].redirect,'manual');
  assert.equal(request.mock.calls[0].arguments[1].credentials,'omit');
  request.mock.mockImplementation(async()=>new Response(null,{status:302,headers:{Location:'/older/chapter-12.5'}}));
  assert.deepEqual(await captureMangaKRoot(root),{status:'unsafe-redirect'});
  request.mock.mockImplementation(async()=>new Response('<script id="__NEXT_DATA__">{"query":{"slug":"another"}}</script>',
    {headers:{'Content-Type':'text/html'}}));
  assert.deepEqual(await captureMangaKRoot(root),{status:'identity-mismatch'});
  request.mock.mockImplementation(async()=>new Response(null,{status:429,headers:{'Retry-After':'120'}}));
  assert.deepEqual(await captureMangaKRoot(root),{status:'blocked',retryAfter:'120'});
  request.mock.mockImplementation(async()=>new Response(null,{status:403}));
  assert.deepEqual(await captureMangaKRoot(root),{status:'blocked',retryAfter:null});
  granted=false;
  assert.deepEqual(await captureMangaKRoot(root),{status:'permission-needed'});
  assert.equal(request.mock.callCount(),5);
  assert.equal(watchers,0);
});

test('MangaK migration checkpoints captured metadata and stops before upload on throttling',async t=>{
  const now=Date.now();
  t.mock.timers.enable({apis:['Date'],now});
  const origin='https://mangak.io';
  const owner={origin:WEBSITE_ORIGIN,userId:'migration-retry-owner'};
  const ownerKey=owner.origin+'|'+owner.userId;
  const other={...owner,userId:'migration-other-owner'};
  await put('settings',{id:'preferences',rules:[
    {owner:ownerKey,origin,host:'mangak.io',kind:'reading',path:'^/([^/]+)(?:/([^/]+))?/?$'},
  ]});
  for (const slug of ['first','second']) {
    const url=origin+'/'+slug+'/chapter-3';
    await put('entries',{id:'migration-retry-'+slug,kind:'reading',title:slug,
      account:{key:ownerKey},identities:['reading:mangak.io:'+slug],references:[{url,chapter:'chapter-3'}]});
  }
  const originalChrome=globalThis.chrome;
  globalThis.chrome={permissions:{contains:async()=>true},runtime:{getURL:()=> 'chrome-extension://fixture/'},
    webRequest:{onHeadersReceived:{addListener(){},removeListener(){}}}};
  t.after(()=>{globalThis.chrome=originalChrome;});
  const html='<script id="__NEXT_DATA__">'+JSON.stringify({query:{slug:'first'},props:{pageProps:{initialManga:{slug:'first',name:'First fixture'}}}})+'</script>';
  const request=t.mock.method(globalThis,'fetch',async url=>url.endsWith('/capabilities') ? Response.json({}) : url.endsWith('/first') ?
    new Response(html,{status:200,headers:{'Content-Type':'text/html'}}) :
    new Response(null,{status:429,headers:{'Retry-After':'120'}}));

  assert.equal((await beginReadingJob(owner,false,true)).scan.total,2);
  await advanceReadingJob(owner);
  assert.equal((await readReadingJob(owner)).scan.completed,1);
  assert.equal((await get('settings','reading-batch|'+ownerKey+'|migration-root|'+origin+'/first')).evidence.metadata.title,'First fixture');
  assert.equal(await advanceReadingJob(other),undefined);
  t.mock.timers.tick(1800);
  await advanceReadingJob(owner);
  await advanceReadingJob(owner);
  const outcome=await advanceReadingJob(owner);
  assert.equal(outcome.finished,true);
  assert.equal(outcome.saved,false);
  assert.equal(outcome.migration.alreadyCurrent,1);
  assert.equal(outcome.migration.pacingWaitMs,1800);
  assert.deepEqual(outcome.migration.failures,{blocked:1});
  assert.equal(Date.parse(outcome.retryAt),now+121800);
  assert.equal((await beginReadingJob(owner,false,true)).finished,true);
  assert.deepEqual(request.mock.calls.filter(call=>call.arguments[0].startsWith(origin)).map(call=>[call.arguments[0],call.arguments[1].method]),
    [[origin+'/first','GET'],[origin+'/second','GET']]);
});

test('duplicate MangaK positions are sent once at the furthest observation and retained exactly',async t=>{
  const origin='https://mangak.io', archiveId='position-order';
  const account={origin:WEBSITE_ORIGIN,userId:'duplicate-position-owner'};
  const owner=account.origin+'|'+account.userId;
  const id='reading-batch|'+owner;
  const root=origin+'/lantern';
  const positions=['chapter-4','chapter-8.5','chapter-7'];
  const references=positions.map(chapter=>({url:root+'/'+chapter+(chapter==='chapter-8.5'?'?panel=7#top':''),
    chapter,captures:[{sourceScanId:archiveId,capturedAt:'2026-12-01T00:00:00.000Z'}]}));
  await put('settings',{id:'preferences',rules:[]});
  await put('entries',{id:'duplicate-position-entry',kind:'reading',title:'Lantern',account:{key:owner},
    identities:['reading:mangak.io:lantern'],references});
  const originalChrome=globalThis.chrome;
  globalThis.chrome={permissions:{contains:async()=>true},runtime:{getURL:()=> 'chrome-extension://fixture/'},
    webRequest:{onHeadersReceived:{addListener(){},removeListener(){}}}};
  t.after(()=>{globalThis.chrome=originalChrome;});
  const html='<script id="__NEXT_DATA__">'+JSON.stringify({query:{slug:'lantern'},props:{pageProps:{initialManga:{slug:'lantern',name:'Lantern'}}}})+'</script>';
  const calls=t.mock.method(globalThis,'fetch',async url=>{
    if (url.endsWith('/capabilities')) return Response.json({savedWork:{revision:1,readingBatch:true,readingProgress:{revision:1}}});
    assert.equal(url,root);
    return new Response(html,{headers:{'Content-Type':'text/html'}});
  });
  await beginReadingJob(account,false,true,archiveId);
  await advanceReadingJob(account);
  await advanceReadingJob(account);
  const job=await get('settings',id);
  assert.equal(job.migration.resumeChoices,0);
  assert.equal(calls.mock.callCount(),2);
  assert.equal(job.payload.captures.length,1);
  const [row]=job.payload.captures;
  assert.equal(row.source.resumeUrl,references[1].url);
  assert.deepEqual(row.progress,{resumeChapter:'chapter-8.5'});
  assert.deepEqual(row.source.observations.map(event=>event.resumeUrl),references.map(ref=>ref.url));
});

test('adaptive migration preserves pending roots through timeout and Retry-After before staging',async t=>{
  const now=Date.now();
  t.mock.timers.enable({apis:['Date'],now});
  const origin='https://mangak.io';
  const account={origin:WEBSITE_ORIGIN,userId:'adaptive-retry-owner'};
  const owner=account.origin+'|'+account.userId;
  const id='reading-batch|'+owner;
  const root=origin+'/slow';
  await put('settings',{id:'preferences',rules:[{owner,origin,host:'mangak.io',kind:'reading',path:'^/([^/]+)/([^/]+)$'}]});
  await put('entries',{id:'adaptive-retry-entry',kind:'reading',title:'Slow fixture',account:{key:owner},
    identities:['reading:mangak.io:slow'],references:[{url:root+'/chapter-3',chapter:'chapter-3'}]});
  const originalChrome=globalThis.chrome;
  globalThis.chrome={permissions:{contains:async()=>true},runtime:{getURL:()=> 'chrome-extension://fixture/'},
    webRequest:{onHeadersReceived:{addListener(){},removeListener(){}}}};
  t.after(()=>{globalThis.chrome=originalChrome;});
  let attempt=0;
  const html='<script id="__NEXT_DATA__">'+JSON.stringify({query:{slug:'slow'},props:{pageProps:{initialManga:{slug:'slow',name:'Slow fixture'}}}})+'</script>';
  const fetches=t.mock.method(globalThis,'fetch',async url=>{
    if (url.endsWith('/capabilities')) return Response.json({});
    assert.equal(url,root);
    attempt++;
    if (attempt===1) {
      assert.equal(Date.parse((await get('settings',id)).retryAt),now+8100);
      throw new DOMException('Fixture timed out','TimeoutError');
    }
    if (attempt===2) return new Response(null,{status:429,headers:{'Retry-After':'90'}});
    const body=new ReadableStream({async start(controller){
      await new Promise(resolve=>setTimeout(resolve,75));
      controller.enqueue(new TextEncoder().encode(html));
      controller.close();
    }});
    return new Response(body,{headers:{'Content-Type':'text/html'}});
  });
  await beginReadingJob(account,false,true);
  const prepared=await get('settings',id);
  await put('settings',{...prepared,pacing:adaptiveTestPolicy(100)});
  await advanceReadingJob(account);
  assert.equal((await get('settings',id)).scan.cursor,0);
  assert.equal(Date.parse((await get('settings',id)).retryAt),now+15000);
  t.mock.timers.tick(14999);
  await advanceReadingJob(account);
  assert.equal(attempt,1);
  t.mock.timers.tick(1);
  await advanceReadingJob(account);
  const throttled=await get('settings',id);
  assert.equal(throttled.scan.cursor,0);
  assert.equal(throttled.key,prepared.key);
  assert.equal(Date.parse(throttled.retryAt),now+105000);
  t.mock.timers.tick(89999);
  const restarted=await import('../extension/core/reading-batch.js?adaptive-retry-control');
  await restarted.advanceReadingJob(account);
  assert.equal(attempt,2);
  t.mock.timers.tick(1);
  await restarted.advanceReadingJob(account);
  await restarted.advanceReadingJob(account);
  const ready=await get('settings',id);
  assert.equal(attempt,3);
  assert.equal(ready.payload.captures.length,1);
  assert.equal(ready.batchId,undefined);
  assert.equal(ready.migration.measurements.transientRetries,1);
  assert.equal(ready.migration.measurements.throttleRetries,1);
  assert.ok(ready.migration.measurements.bodyMs>=60);
  assert.ok(ready.migration.rateLimitWaitMs>89000);
  assert.ok(ready.migration.backoffWaitMs-ready.migration.rateLimitWaitMs>14000);
});

test('reading sync waits for the durable Website retry time', async () => {
  const account={origin:'http://127.0.0.1:43122',userId:'fixture-owner',token:'fixture-bearer'};
  const id='reading-batch|'+account.origin+'|'+account.userId;
  const batchId='0123456789abcdef01234567';
  const retryAt=new Date(Date.now()+60_000).toISOString();
  const calls=[];
  const fetchOriginal=globalThis.fetch;
  globalThis.fetch=async (url,options)=>{
    calls.push({url,options});
    const done=url.endsWith('/process');
    return Response.json({batchId,state:done?'complete':'pending',remaining:done?0:1,...(!done&&{retryAt})},
      {status:done?200:202});
  };
  try {
    await put('settings',{id,key:'retained-idempotency-key',allowProviders:false,payload:{captures:[{title:'Fixture'}]}});
    const staged=await advanceReadingJob(account);
    assert.equal(staged.retryAt,retryAt);
    assert.equal(calls[0].options.headers['Idempotency-Key'],'retained-idempotency-key');
    assert.equal((await get('settings',id)).payload,undefined);
    assert.equal((await advanceReadingJob(account)).receipt.remaining,1);
    assert.equal(calls.length,1);
    await put('settings',{...await get('settings',id),retryAt:new Date(0).toISOString()});
    assert.equal((await advanceReadingJob(account)).receipt.state,'complete');
    assert.equal(calls[1].url,account.origin+'/api/companion/v1/reading-batches/'+batchId+'/process');
    assert.equal((await advanceReadingJob(account)).receipt.remaining,0);
    assert.equal(calls.length,2);
  } finally {
    globalThis.fetch=fetchOriginal;
  }
});

test('an acknowledged provider deferral leaves another batch free to stage and survives a worker reload',async t=>{
  const now=Date.now();
  t.mock.timers.enable({apis:['Date'],now});
  const account={origin:'http://127.0.0.1:43122',userId:'deferred-part-owner',token:'fixture-bearer'};
  const path=account.origin+'/api/companion/v1/reading-batches';
  const id='reading-batch|'+account.origin+'|'+account.userId;
  const first='0123456789abcdef01234567', second='fedcba9876543210fedcba98';
  const deadline=new Date(now+60_000).toISOString();
  const calls=[];
  t.mock.method(globalThis,'fetch',async (url,{headers})=>{
    calls.push({url,key:headers['Idempotency-Key']});
    if (url===path) return Response.json({batchId:second,state:'pending',counts:{queued:1}},{status:202});
    assert.equal(url,path+'/'+first+'/process');
    return Response.json({batchId:first,state:'pending',counts:{queued:0,deferred:1},
      retryAt:new Date(Date.now()+60_000).toISOString()});
  });
  await put('settings',{id,revision:1,incremental:true,batchId:first,key:'first-key',
    expected:{saved:{progress:{resumeChapter:'chapter-12.5'}}},
    remainingUploads:[{key:'second-key',payload:{captures:[{sourceKey:'next'}]}}]});
  const parked=await advanceReadingJob(account);
  assert.equal(parked.deferredParts[0].batchId,first);
  assert.equal((await get('settings',id)).deferredParts[0].expected.saved.progress.resumeChapter,'chapter-12.5');
  const restarted=await import('../extension/core/reading-batch.js?pending-parts');
  await restarted.advanceReadingJob(account);
  assert.deepEqual(calls,[{url:path+'/'+first+'/process',key:undefined},{url:path,key:'second-key'}]);
  const active=await get('settings',id);
  assert.equal(active.batchId,second);
  // This fixture exercises the scheduler after the successor's readback.
  await put('settings',{...active,batchId:undefined,receipt:undefined});
  assert.equal((await restarted.readReadingJob(account)).retryAt,deadline);
  t.mock.timers.tick(59999);
  await restarted.advanceReadingJob(account);
  assert.equal(calls.length,2);
  t.mock.timers.tick(1);
  await restarted.advanceReadingJob(account);
  assert.deepEqual(calls[2],{url:path+'/'+first+'/process',key:undefined});
  assert.equal((await get('settings',id)).deferredParts[0].batchId,first);
});

test('a background upload keeps its durable key and ignores replies from an expired claim',async t=>{
  const now=Date.now();
  t.mock.timers.enable({apis:['Date'],now});
  const account={origin:'http://127.0.0.1:43122',userId:'background-owner',token:'fixture-bearer'};
  const id='reading-batch|'+account.origin+'|'+account.userId;
  const batchId='0123456789abcdef01234567';
  const sends=[];
  t.mock.method(globalThis,'fetch',async (_url,{headers})=>{
    sends.push(headers['Idempotency-Key']);
    return Response.json({batchId,state:'pending',counts:{queued:1}},{status:202});
  });
  await put('settings',{id,incremental:true,key:'stable-key',payload:{captures:[{sourceKey:'one'}]}});
  const callbacks=[];
  const dispatch=(request,settle)=>callbacks.push({request,settle});
  await advanceReadingJob(account,dispatch);
  assert.equal((await readReadingJob(account)).retryAt,new Date(now+35000).toISOString());
  const lost=await callbacks[0].request();
  const restarted=await import('../extension/core/reading-batch.js?upload-claim');
  t.mock.timers.tick(34999);
  await restarted.advanceReadingJob(account,dispatch);
  assert.equal(callbacks.length,1);
  t.mock.timers.tick(1);
  await restarted.advanceReadingJob(account,dispatch);
  assert.equal(callbacks.length,2);
  const retry=await callbacks[1].request();
  assert.equal(await callbacks[0].settle(lost),undefined);
  assert.equal((await get('settings',id)).batchId,undefined);
  await callbacks[1].settle(retry);
  assert.equal((await get('settings',id)).batchId,batchId);
  assert.deepEqual(sends,['stable-key','stable-key']);
});

test('a linked row is verified from a mixed receipt while the batch remains deferred',async t=>{
  const now=Date.now();
  t.mock.timers.enable({apis:['Date'],now});
  const account={origin:'http://127.0.0.1:43122',userId:'partial-readback-owner',token:'fixture-bearer'};
  const id='reading-batch|'+account.origin+'|'+account.userId;
  const batchId='1'.repeat(24), trackingId='2'.repeat(24), mediaId='3'.repeat(24);
  const linkedKey='a'.repeat(64), deferredKey='b'.repeat(64);
  const resumeUrl='https://mangak.io/fixture/chapter-34.5';
  const saved={sourceKey:linkedKey,trackingId,mediaId,trackingRevision:7};
  const linked={...saved,state:'linked',saved};
  const pending={batchId,state:'pending',counts:{queued:0,linked:1,deferred:1},total:2,
    retryAt:new Date(now+60000).toISOString(),outcomes:[linked,{state:'deferred',sourceKey:deferredKey,reason:'provider-unavailable'}]};
  const callbacks=[], calls=[];
  const dispatch=(request,settle)=>callbacks.push({request,settle});
  t.mock.method(globalThis,'fetch',async url=>{
    const route=new URL(url).pathname;
    calls.push(route);
    if (route.endsWith('/process')) return Response.json(pending);
    if (route.endsWith('/reading-inventory/'+trackingId)) {
      return Response.json({binding:{trackingId,mediaId,trackingRevision:7,workState:'identified',
        tracking:{status:'reading',resumeChapter:'34.5',completedChapter:'34',rating:9}},
      rows:[{sourceKey:linkedKey,sourceRevision:1,resumeUrl}]});
    }
    throw new Error('Unexpected Website request '+route);
  });
  await put('settings',{id,revision:1,incremental:true,batchId,key:'accepted-batch',
    expected:{[linkedKey]:{source:{resumeUrl}},[deferredKey]:{source:{resumeUrl}}}});
  await advanceReadingJob(account,dispatch);
  await callbacks[0].settle(await callbacks[0].request());
  const interrupted=await readReadingJob(account);
  assert.equal(interrupted.deferredParts[0].batchId,batchId);
  const legacy=(await get('settings',id)).deferredParts[0].expected[deferredKey];
  assert.equal(legacy.result.reason,'provider-unavailable');
  assert.equal(legacy.proof,undefined);
  assert.deepEqual(interrupted.returnedStates,{queued:0,deferred:1,linked:1,tentative:0,review:0});
  assert.equal(interrupted.verifiedCaptures,0);
  assert.equal(interrupted.saved,false);
  const restarted=await import('../extension/core/reading-batch.js?partial-proof-queue');
  await restarted.advanceReadingJob(account,dispatch);
  await callbacks[1].settle(await callbacks[1].request());
  const proof=await restarted.readReadingJob(account);
  assert.equal(proof.verifiedCaptures,1);
  assert.equal(proof.saved,false);
  assert.equal(proof.retryAt,pending.retryAt);
  assert.equal((await get('settings',id+'|source|'+linkedKey)).binding.resumeUrl,resumeUrl);
  assert.equal(await get('settings',id+'|source|'+deferredKey),undefined);
  assert.deepEqual(calls.map(route=>route.split('/').at(-1)),['process',trackingId]);
});

test('Website Retry-After survives staging errors without changing the idempotency key',async t=>{
  const now=Date.now();
  t.mock.timers.enable({apis:['Date'],now});
  const account={origin:'http://127.0.0.1:43122',userId:'retry-header-owner',token:'fixture-bearer'};
  const id='reading-batch|'+account.origin+'|'+account.userId;
  const calls=[];
  const fetchOriginal=globalThis.fetch;
  globalThis.fetch=async (_url,{headers})=>{
    calls.push(headers['Idempotency-Key']);
    return calls.length===1 ? Response.json({message:'Retry fixture'},{status:429,headers:{'Retry-After':'90'}}) :
      Response.json({batchId:'0123456789abcdef01234567',state:'pending'},{status:202});
  };
  try {
    await put('settings',{id,key:'retained-header-key',payload:{captures:[{title:'Fixture'}]}});
    await advanceReadingJob(account);
    assert.equal(Date.parse((await get('settings',id)).retryAt),now+90000);
    t.mock.timers.tick(89999);
    await advanceReadingJob(account);
    assert.deepEqual(calls,['retained-header-key']);
    t.mock.timers.tick(1);
    await advanceReadingJob(account);
    assert.deepEqual(calls,['retained-header-key','retained-header-key']);
  } finally {globalThis.fetch=fetchOriginal;}
});

test('reading alarms and short continuations preserve account fencing, cooldown and backoff', async t => {
  const events={addListener() {}};
  const extensionOrigin='chrome-extension://fixture/';
  const ownerA={auth:'device',origin:WEBSITE_ORIGIN,userId:'alarm-owner-a',token:'fixture-a',expiresAt:Date.now()+600_000};
  const ownerB={...ownerA,userId:'alarm-owner-b',token:'fixture-b'};
  let account=ownerA;
  const messages=[], alarmListeners=[];
  const originalChrome=globalThis.chrome, originalFetch=globalThis.fetch;
  const calls=[], alarms=[], armed=new Map();
  globalThis.chrome={
    runtime:{id:'fixture',getURL:()=>extensionOrigin,onInstalled:events,onStartup:events,
      onMessage:{addListener:listener=>messages.push(listener)}},
    webNavigation:{onBeforeNavigate:events,onHistoryStateUpdated:events,onReferenceFragmentUpdated:events},
    tabs:{onUpdated:events,onRemoved:events},permissions:{onAdded:events,onRemoved:events,contains:async()=>true},
    alarms:{onAlarm:{addListener:listener=>alarmListeners.push(listener)},get:async name=>armed.get(name),
      create:async(name,options)=>{const event={name,...options};alarms.push(event);armed.set(name,event);},clear:async name=>armed.delete(name)},
    storage:{session:{get:async key=>key==='account'?{account}:{}}},
  };
  globalThis.fetch=async (url,{headers})=>{
    calls.push({url,bearer:headers.Authorization,key:headers['Idempotency-Key']});
    const batchId=headers.Authorization==='Bearer fixture-a'?'0123456789abcdef01234567':'fedcba9876543210fedcba98';
    return Response.json({batchId,state:'pending',remaining:1,retryAt:new Date(Date.now()+60_000).toISOString()},{status:202});
  };
  const ownerKey=account=>account.origin+'|'+account.userId;
  const jobId=account=>'reading-batch|'+ownerKey(account);
  const sendPanel=(type,fields={})=>new Promise(resolve=>{
    const handled=messages.map(listener=>listener({type,...fields},{id:'fixture',url:extensionOrigin+'panel.html'},resolve));
    assert.equal(handled.filter(v=>v===true).length,1);
  });
  const alarmName=owner=>'omnilist-reading-batch|'+ownerKey(owner);
  const alarm=async(owner=account)=>{
    const name=alarmName(owner);
    armed.delete(name);
    for (const listener of alarmListeners) listener({name});
    await accountOperation(()=>undefined);
  };
  try {
    for (const owner of [ownerA,ownerB]) await put('settings',{id:jobId(owner),key:owner.userId,
      allowProviders:false,payload:{captures:[{title:'Fixture'}]}});
    const pending=await get('settings',jobId(ownerA));
    const durableDue=Date.now()+60_000;
    await put('settings',{...pending,retryAt:new Date(durableDue).toISOString()});
    await import('../extension/worker.js');
    await accountOperation(()=>undefined);
    assert.deepEqual([...armed.values()],[{name:alarmName(ownerA),when:durableDue}]);
    assert.equal(calls.length,0);
    await put('settings',pending);

    const priorA=await sendPanel('reading-batch-status');
    assert.equal(priorA.ok,true);
    assert.equal(typeof priorA.value,'object');
    assert.ok(priorA.value);
    await alarm();
    const savedA=await get('settings',jobId(ownerA));
    assert.equal(savedA.batchId,'0123456789abcdef01234567');
    assert.equal((await get('settings',jobId(ownerB))).batchId,undefined);

    account={...ownerB,expiresAt:Date.now()};
    await alarm(ownerA);
    assert.deepEqual(await sendPanel('reading-batch-next',{owner:ownerKey(ownerA)}),
      {ok:false,error:'The linked account changed.'});
    assert.equal(calls.length,1);
    assert.equal((await get('settings',jobId(ownerB))).batchId,undefined);
    account=ownerB;
    const priorB=await sendPanel('reading-batch-status');
    assert.ok(priorB.ok&&priorB.value);
    await alarm();
    assert.equal((await get('settings',jobId(ownerB))).batchId,'fedcba9876543210fedcba98');
    assert.deepEqual(await get('settings',jobId(ownerA)),savedA);
    assert.deepEqual(calls,[ownerA,ownerB].map(owner=>({url:owner.origin+'/api/companion/v1/reading-batches',
      bearer:'Bearer '+owner.token,key:owner.userId})));

    const roots=Array.from({length:7},(_,i)=>({source:{origin:'https://mangak.io',url:'https://mangak.io/fixture-'+i},title:'Fixture '+i}));
    const seedScan=async ()=>{
      account=ownerA;
      await put('settings',{id:jobId(ownerA)+'|plan',roots});
      await put('settings',{id:jobId(ownerA),key:'scan-fixture',evidence:{},scan:{cursor:0,total:roots.length,attempts:0,retries:0}});
    };
    const readScan=()=>get('settings',jobId(ownerA));
    const advanceClock=async ms=>{
      t.mock.timers.tick(ms);
      await accountOperation(()=>undefined);
    };
    const probes=[];
    let status=200;
    globalThis.fetch=async url=>{
      probes.push({url,at:Date.now()});
      return new Response('',{status,...(status===429&&{headers:{'Retry-After':'90'}})});
    };
    t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
    await seedScan();
    await alarm();
    await advanceClock(1799);
    assert.equal(probes.length,1);
    for (const delay of [1,1800,1800,1800,1800]) await advanceClock(delay);
    assert.equal((await readScan()).scan.cursor,6);
    assert.equal(probes.length,6);
    assert.ok(probes.slice(1).every((probe,i)=>probe.at-probes[i].at===1800));
    assert.equal(alarms.at(-1).when,Date.now()+60_000);
    await advanceClock(59_999);
    assert.equal(probes.length,6);
    await advanceClock(1);
    await alarm();
    assert.equal((await readScan()).scan.cursor,7);
    assert.equal(new Set(probes.map(probe=>probe.url)).size,7);

    for (const denied of [403,429]) {
      probes.length=0;
      status=200;
      await seedScan();
      await alarm();
      status=denied;
      await advanceClock(1800);
      await advanceClock(5000);
      assert.equal(probes.length,2);
      assert.equal((await readScan()).scan.stopped,true);
      assert.deepEqual((await readScan()).evidence,{'metadata-unavailable':1,blocked:1,'not-checked-after-block':5});
    }

    probes.length=0;
    status=500;
    await seedScan();
    await alarm();
    assert.equal((await readScan()).scan.cursor,0);
    assert.equal(Date.parse((await readScan()).retryAt),Date.now()+15_000);
    await advanceClock(14_999);
    assert.equal(probes.length,1);

    probes.length=0;
    status=200;
    await seedScan();
    await alarm();
    account=ownerB;
    await advanceClock(1800);
    assert.equal(probes.length,1);
    assert.equal((await readScan()).scan.cursor,1);
    assert.equal((await get('settings',jobId(ownerB))).batchId,'fedcba9876543210fedcba98');

    // Use real short timers for the adaptive path. No panel continuation or
    // second alarm should be necessary to cross the old six-request boundary.
    t.mock.timers.reset();
    probes.length=0;
    await seedScan();
    globalThis.chrome.webRequest={onHeadersReceived:{addListener(){},removeListener(){}}};
    await put('settings',{id:jobId(ownerA)+'|plan',roots,rows:[]});
    await put('settings',{...(await readScan()),pacing:adaptiveTestPolicy(15),
      scan:{cursor:0,total:roots.length,attempts:0,retries:0,phase:'conversion',
        combined:true,checked:{},chain:[],sourceRequestMs:0,pacingWaitMs:0}});
    await alarm();
    const deadline=Date.now()+2500;
    while (!(await readScan()).finished && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal((await readScan()).finished,true);
    assert.equal(probes.length,7);
    assert.ok(probes.slice(1).every((probe,i)=>probe.at-probes[i].at>=15));

    // Simulate a saved adaptive deadline above the old 2.5s cutoff.
    probes.length=0;
    await seedScan();
    const adaptiveDue=Date.now()+3000;
    await put('settings',{id:jobId(ownerA)+'|plan',roots:roots.slice(0,1),rows:[]});
    await put('settings',{...(await readScan()),pacing:adaptiveTestPolicy(15),retryAt:new Date(adaptiveDue).toISOString(),
      scan:{cursor:0,total:1,attempts:0,retries:0,phase:'conversion',
        combined:true,checked:{},chain:[],sourceRequestMs:0,pacingWaitMs:0}});
    await alarm();
    assert.equal(probes.length,0);
    assert.ok(alarms.at(-1).when>=Date.now()+29000);
    const timerDeadline=adaptiveDue+2000;
    while (!(await readScan()).finished && Date.now()<timerDeadline) await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal((await readScan()).finished,true);
    assert.equal(probes.length,1);
    assert.ok(probes[0].at>=adaptiveDue&&probes[0].at<timerDeadline);
  } finally {
    globalThis.chrome=originalChrome;
    globalThis.fetch=originalFetch;
  }
});

test('a tagged series redirect needs the exact case-sensitive ID, handle and reader slug',async t=>{
  const old=globalThis.chrome;
  globalThis.chrome={permissions:{contains:async()=>true},runtime:{getURL:()=> 'chrome-extension://test/'},
    webRequest:{onHeadersReceived:{addListener(){},removeListener(){}}}};
  t.after(()=>{globalThis.chrome=old;});
  const origin='https://mangak.io', handle='Xy12Za34-fresh', path='/titles/'+handle;
  const request=t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:301,headers:{location:path}}));
  assert.deepEqual(await captureMangaKRoot(origin+'/fresh'),{status:'redirect',root:origin+path});
  const series={id:'Xy12Za34',name:'Fresh Name',url:path,slug:'fresh',altNames:['None','Manhwa','Manga for Two','Fresh Alias'],authors:[{name:'Studio'},{name:'Updating'}]};
  const data={query:{slug:handle},props:{pageProps:{initialManga:series}}};
  request.mock.mockImplementation(async()=>new Response('<script id="__NEXT_DATA__">'+JSON.stringify(data)+'</script>',
    {headers:{'content-type':'text/html'}}));
  const page=await captureMangaKRoot(origin+path);
  assert.equal(page.status,'resolved');
  assert.equal(page.root,origin+'/fresh');
  assert.equal(page.evidence.metadata.seriesId,series.id);
  assert.deepEqual(page.evidence.aliases,['Manga for Two','Fresh Alias']);
  assert.deepEqual(page.evidence.metadata.authors,['Studio']);
  assert.equal(mangaKResume('https://mangabuddy.com/fresh/chapter-1.5?x=2#p',page.root),origin+'/fresh/chapter-1.5?x=2#p');
  series.id='xy12Za34';
  assert.equal((await captureMangaKRoot(origin+path)).status,'identity-mismatch');
  for(const blocked of [path+'/Xy12Za35-chapter-1',path+'?q=x','/titles/abc-fresh','/titles/Fresh']) {
    assert.equal((await captureMangaKRoot(origin+blocked)).status,'invalid-root');
  }
});
