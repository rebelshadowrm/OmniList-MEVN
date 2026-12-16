import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import {get,put} from '../extension/core/db.js';
import {advanceReadingJob,beginReadingJob,readReadingJob} from '../extension/core/reading-batch.js';
import {accountOperation} from '../extension/core/linked-account.js';
import {WEBSITE_ORIGIN} from '../extension/core/website.js';
import {captureMangaKRoot,mangaKLocator,mangaKResume} from '../extension/core/mangak-migration.js';
import {adaptReaderInterval,defaultReaderPacing,parseReaderPacing,readReaderPacing,readerBackoffDue,readerPacingDue} from '../extension/core/reader-pacing.js';

const adaptiveTestPolicy=minimumIntervalMs=>parseReaderPacing({
  source:'https://mangak.io',approvalRef:'isolated-fixture',minimumIntervalMs,
  burstRequests:null,burstPauseMs:0,adaptive:{initialIntervalMs:minimumIntervalMs},
});

test('adaptive reader interval responds to separate network, persistence and worker-lag measurements',()=>{
  const pacing=adaptiveTestPolicy(100);
  const clean={headersMs:3,bodyMs:3,parseMs:1,persistMs:2,lagMs:1};
  assert.deepEqual(adaptReaderInterval(pacing,undefined,clean),{intervalMs:100,pressured:false});
  assert.deepEqual(adaptReaderInterval(pacing,100,{...clean,bodyMs:120}),{intervalMs:246,pressured:true});
  assert.deepEqual(adaptReaderInterval(pacing,100,{...clean,persistMs:80}),{intervalMs:162,pressured:true});
  assert.deepEqual(adaptReaderInterval(pacing,100,{...clean,lagMs:100}),{intervalMs:200,pressured:true});
  assert.equal(readerPacingDue(pacing,6,1000,1001,20),1100);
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
  const request=t.mock.method(globalThis,'fetch',async url=>url.endsWith('/first') ?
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
  assert.deepEqual(request.mock.calls.map(call=>[call.arguments[0],call.arguments[1].method]),
    [[origin+'/first','GET'],[origin+'/second','GET']]);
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
  assert.equal(fetches.mock.callCount(),1);
  t.mock.timers.tick(1);
  await advanceReadingJob(account);
  const throttled=await get('settings',id);
  assert.equal(throttled.scan.cursor,0);
  assert.equal(throttled.key,prepared.key);
  assert.equal(Date.parse(throttled.retryAt),now+105000);
  t.mock.timers.tick(89999);
  const restarted=await import('../extension/core/reading-batch.js?adaptive-retry-control');
  await restarted.advanceReadingJob(account);
  assert.equal(fetches.mock.callCount(),2);
  t.mock.timers.tick(1);
  await restarted.advanceReadingJob(account);
  await restarted.advanceReadingJob(account);
  const ready=await get('settings',id);
  assert.equal(fetches.mock.callCount(),3);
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
  let account=ownerA, onMessage, onAlarm;
  const originalChrome=globalThis.chrome, originalFetch=globalThis.fetch;
  const calls=[], alarms=[], armed=new Map();
  globalThis.chrome={
    runtime:{id:'fixture',getURL:()=>extensionOrigin,onInstalled:events,onStartup:events,
      onMessage:{addListener:listener=>{onMessage=listener;}}},
    webNavigation:{onHistoryStateUpdated:events,onReferenceFragmentUpdated:events},
    tabs:{onUpdated:events},permissions:{onAdded:events,onRemoved:events,contains:async()=>true},
    alarms:{onAlarm:{addListener:listener=>{onAlarm=listener;}},get:async name=>armed.get(name),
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
    assert.equal(onMessage({type,...fields},{id:'fixture',url:extensionOrigin+'panel.html'},resolve),true);
  });
  const alarmName=owner=>'omnilist-reading-batch|'+ownerKey(owner);
  const alarm=async(owner=account)=>{
    const name=alarmName(owner);
    armed.delete(name);
    onAlarm({name});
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
  } finally {
    globalThis.chrome=originalChrome;
    globalThis.fetch=originalFetch;
  }
});
