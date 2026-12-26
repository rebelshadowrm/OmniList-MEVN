import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import {get,put,transaction} from '../extension/core/db.js';
import {accountKey,accountGameSourceClaim,readGameInterests,readInventoryBatch,
  readSavedWorkCapabilities,retryDelay} from '../extension/core/account.js';
import {readbackLimit,verifyReadingBinding,verifiedReadingCleanup} from '../extension/core/reading-evidence.js';
import {confirmReadingJob,planReadingCaptures,reusableSeries} from '../extension/core/reading-batch.js';
import {privateMetadataTtl} from '../extension/core/private-aliases.js';
import {beginManifest,manifestStatus,resumeManifest} from '../extension/core/manifest-job.js';
import {browserArchive,importedArchive} from '../extension/core/archive.js';
import {captureBrowser,cleanupPreview,closePreview,noteCleanupNavigation} from '../extension/core/browser.js';
import {saveArchive,saveInboxDiscoveries,saveManifestReading} from '../extension/core/library.js';
import {backupLibrary,gameDiscoveries,libraryReceipts,restoreLibrary} from '../extension/core/transfer.js';
import {readingView} from '../extension/core/reading-filters.js';
import {matchingCapturedResume} from '../extension/account-library.js';
import {describe} from '../extension/core/adapters.js';
import {discoverySource,f95Thread} from '../extension/core/game-source.js';
import {advanceInterests,beginInterests,freshInterestEvidence,interestId} from '../extension/core/game-interests.js';
import {compareVersions,gameAssessment,gameGrade,gameInbox,matchesGameFilter,setGameState} from '../extension/core/games.js';
import {reviewSavedReadingConflict,syncSavedReadingProgress} from '../extension/core/saved-reading-progress.js';

const instant=Date.UTC(2026,11,20,1);
const origin='http://127.0.0.1:5223';
const account=userId=>({origin,userId,token:'fixture-device-token'});
const capabilities={available:true,savedWork:{revision:1,readingBatch:true,readingProgress:{revision:1,vizActionRead:true},
  readingReadback:{revision:1,limit:50},gameInterests:{revision:1,privateDetails:true,archiveById:true,planToPlay:true}}};
const api='/api/companion/v1';
const oid=n=>String(n).padStart(24,'0');
const source=n=>String(n).padStart(64,'0');
const base='https://mangak.io/';
const series=n=>base+'work-'+n;
const chapter=n=>series(n)+'/chapter-14';
const thread=(id,slug='synthetic')=>'https://f95zone.to/threads/'+slug+'.'+id+'/';
const capture=(id,url,index=0)=>({id,url,title:'Fixture '+id,index,windowId:99,groupId:-1,pinned:false,active:false,
  incognito:false,discarded:false,status:'complete',pendingUrl:null});
const makeArchive=tabs=>browserArchive(tabs,[],[{id:99,type:'normal',incognito:false}],{},'fixture-session');
const clock=t=>{
  let now=instant;
  t.mock.method(Date,'now',()=>now);
  return delta=>now+=delta;
};
function browser(t,tabs) {
  const memory={}, removed=[];
  const prior=globalThis.chrome;
  globalThis.chrome={
    runtime:{getURL:path=>'chrome-extension://fixture/'+path},
    storage:{session:{
      get:async key=>({[key]:structuredClone(memory[key])}),
      set:async values=>Object.assign(memory,structuredClone(values)),
      remove:async key=>{delete memory[key];},
    }},
    windows:{getAll:async()=>[{id:99,type:'normal',incognito:false}]},
    tabs:{query:async()=>structuredClone(tabs),remove:async id=>{
      const index=tabs.findIndex(tab=>tab.id===id);
      assert.ok(index>=0);
      removed.push(id);
      tabs.splice(index,1);
    }},
    tabGroups:{query:async()=>[]},
  };
  t.after(()=>{if(prior)globalThis.chrome=prior;else delete globalThis.chrome;});
  return {memory,removed};
}
function mockWebsite(t,responder) {
  const calls=[];
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    assert.ok(url.startsWith(origin+api+'/'));
    assert.equal(options.credentials,'omit');
    assert.equal(options.redirect,'error');
    assert.ok(options.signal instanceof AbortSignal);
    const route=url.slice((origin+api).length);
    calls.push(route);
    return responder(route,options,calls);
  });
  return calls;
}

test('one bounded anonymous Website wake for concurrent callers with no cached grant',async t=>{
  let resolve;
  const pending=new Promise(done=>{resolve=done;});
  const calls=mockWebsite(t,async(route,options,calls)=>{
    assert.equal(route,'/capabilities');
    assert.ok(!options.headers.Authorization);
    if (calls.length===1) return pending;
    return Response.json({available:true,savedWork:{readingBatch:true}});
  });
  const first=readSavedWorkCapabilities(account('wake-a')),second=readSavedWorkCapabilities(account('wake-b'));
  assert.equal(calls.length,1);
  resolve(Response.json(capabilities));
  assert.deepEqual(await first,capabilities.savedWork);
  assert.deepEqual(await second,capabilities.savedWork);
  assert.equal(await readSavedWorkCapabilities(account('wake-c')),undefined);
  assert.equal(calls.length,2);
  assert.equal(readbackLimit({readingReadback:{revision:1,limit:900}}),50);
  assert.equal(readbackLimit({readingReadback:{revision:2,limit:50}}),0);
  assert.equal(retryDelay({retryAfter:'71'},0,instant),71000);
  assert.equal(retryDelay({retryAfter:new Date(instant+90000).toUTCString()},0,instant),90000);
  const delayed=retryDelay({},2,instant);
  assert.ok(delayed>=20000&&delayed<=25000);
});

test('manifest survives sleeping Website, disconnect, 429, restart and missing capabilities without crossing owners',async t=>{
  const advance=clock(t),a=account('manifest'),other=account('manifest-other'),owner=accountKey(a);
  const archive=makeArchive([capture(1,chapter(1)),capture(2,chapter(1),1)]);
  await saveArchive(archive,false,{owner});
  const calls=mockWebsite(t,async(route,options,calls)=>{
    assert.equal(route,'/capabilities');
    const frozen=await get('settings','selected-manifest|'+owner);
    assert.equal(frozen.archiveId,archive.id);
    assert.equal(frozen.counts.total,2);
    assert.equal(frozen.counts['duplicate-occurrence'],1);
    assert.equal(Object.keys(frozen.occurrences).length,2);
    if (calls.length===1) return Response.json({},{status:503});
    if (calls.length===2) throw Error('Disconnected');
    if (calls.length===3) return Response.json({},{status:429,headers:{'Retry-After':'90'}});
    return Response.json({available:true});
  });
  const first=await beginManifest(a,{archiveId:archive.id});
  assert.ok(first.pendingSetup&&!first.done&&first.retryAt>instant);
  await assert.rejects(beginManifest(other,{archiveId:archive.id}),/could not be verified/);
  assert.equal(await resumeManifest(other),null);
  assert.equal(await manifestStatus(other),null);
  await resumeManifest(a);
  assert.equal(calls.length,1);
  const reboot=await import('../extension/core/manifest-job.js?restart');
  advance(7000);
  assert.ok((await reboot.resumeManifest(a)).pendingSetup);
  advance(13000);
  const limited=await reboot.resumeManifest(a);
  assert.equal(limited.retryAt,Date.now()+90000);
  advance(89999);
  await reboot.resumeManifest(a);
  assert.equal(calls.length,3);
  advance(1);
  const legacy=await reboot.resumeManifest(a);
  assert.ok(legacy.paused&&!legacy.done&&legacy.pendingSetup);
  assert.equal(calls.length,4);
  assert.equal(await get('settings','reading-batch|'+owner),undefined);
  assert.equal((await get('archives',archive.id)).checksum,(await get('settings','selected-manifest|'+owner)).checksum);
});

test('series metadata reuse expires at acquisition time and rejects ambiguous redirects',()=>{
  const a=series(21),b=series(22),alias=series(23);
  const cached={root:a,lookupRoots:[a,alias],acquiredAt:instant,
    sourceEvidence:{metadata:{title:'Fixture'},aliases:[]}};
  const matches=reusableSeries([cached],[a,b,alias],instant+privateMetadataTtl-1);
  assert.deepEqual(matches.map(row=>row?.root),[a,undefined,a]);
  assert.equal(matches[0].acquiredAt,instant);
  assert.equal(reusableSeries([cached],[alias],instant+privateMetadataTtl)[0],null);
  assert.equal(reusableSeries([cached],[a],instant-1)[0],null);
  assert.equal(reusableSeries([{...cached,sourceEvidence:{}}],[a],instant)[0],null);
  assert.equal(reusableSeries([cached,{...cached,root:b,lookupRoots:[alias]}],[alias],instant)[0],null);
});

test('different reader positions keep the exact URL and chapter, flag an unsupported variant and gate VIZ action URLs',async()=>{
  const a=account('viz'),owner=accountKey(a);
  const viz=n=>'https://www.viz.com/shonenjump/synthetic-direct-18109-chapter-'+n+'/chapter/'+(100+n)+'/';
  const urls=[viz(11),viz(12)+'?action=read',viz(10)+'?origin=other'];
  const archive=makeArchive(urls.map((url,i)=>capture(20+i,url,i)));
  const seen=await saveManifestReading(archive,owner);
  assert.equal(Object.keys(seen).length,3);
  const plan=async vizActionRead=>(await planReadingCaptures(a,true,true,1,archive.id,undefined,{vizActionRead})).rows[0];
  const supported=await plan(true),legacy=await plan(false);
  assert.equal(supported.row.source.series,'synthetic-direct-18109');
  assert.equal(supported.row.source.chapterPattern,'viz-shonen-jump');
  assert.equal(supported.localSource.originals.length,3);
  assert.deepEqual(supported.row.source.observations.map(item=>item.resumeUrl),urls.slice(0,2));
  assert.deepEqual(supported.row.source.observations.map(item=>item.resumeChapter),['11','12']);
  assert.ok(!legacy.row.source.observations);
  assert.equal(legacy.localSource.originals.length,3);
});

function sample(n=41) {
  const sourceKey=source(n),trackingId=oid(100+n),mediaId=oid(200+n);
  const observedAt=new Date(instant).toISOString();
  const event={resumeUrl:chapter(n),resumeChapter:'14',observedAt};
  const expected={source:{resumeUrl:chapter(n),observations:[event]},progress:{resumeChapter:'14'}};
  const saved={sourceKey,trackingId,mediaId,trackingRevision:7};
  const outcome={sourceKey,trackingId,mediaId,state:'linked',resolution:'identified',saved};
  const binding={trackingId,mediaId,trackingRevision:7,workState:'identified',
    tracking:{status:'completed',rating:8,resumeChapter:'19',completedChapter:'25'}};
  const row={sourceKey,sourceRevision:1,resolution:'identified',resumeUrl:chapter(n),progress:{resumeChapter:'14'}};
  const view={sourceKey,trackingId,binding,rows:[row],observations:[event],next:null};
  const local={archiveId:'sample',originals:[{url:event.resumeUrl,chapter:event.resumeChapter,observedAt,archiveId:'sample'}],
    root:series(n),binding:{...saved,revision:7,sourceRevision:1,state:'linked',resolution:'identified',workState:'identified',archiveId:'sample'}};
  const tab={id:String(n),url:event.resumeUrl,capturedAt:observedAt};
  return {sourceKey,trackingId,mediaId,event,expected,outcome,view,local,tab};
}

test('batch readback retains proved siblings, resumes only missing work and preserves personal progress',async t=>{
  const advance=clock(t),a=account('partial'),owner=accountKey(a);
  const rows=[sample(41),sample(42)],batchId=oid(800);
  const job={id:'reading-batch|'+owner,archiveId:'sample',revision:1,incremental:true,readbackLimit:50,
    key:crypto.randomUUID(),batchId,receipt:{batchId,state:'complete',total:2},
    expected:Object.fromEntries(rows.map(row=>[row.sourceKey,row.expected]))};
  for (const row of rows) await put('settings',{id:job.id+'|source|'+row.sourceKey,...row.local,binding:undefined});
  await put('settings',job);
  const requested=[];
  mockWebsite(t,async(route,options)=>{
    if (route.startsWith('/reading-batches/')) {
      const offset=Number(new URL(api+route,origin).searchParams.get('offset'));
      return Response.json({...job.receipt,outcomes:rows.slice(offset).map(row=>row.outcome)});
    }
    if (route.startsWith('/sync?')) return Response.json({changes:[],cursor:0,hasMore:false});
    assert.equal(route,'/reading-inventory/readback');
    const {items}=JSON.parse(options.body);
    requested.push(items.map(item=>item.sourceKey));
    return Response.json({ownerId:a.userId,items:items.map(item=>requested.length===1&&item.sourceKey===rows[1].sourceKey?
      {...item,missing:true}:rows.find(row=>row.sourceKey===item.sourceKey).view)});
  });
  const partial=await confirmReadingJob(a);
  assert.equal(partial.saved,false);
  assert.equal(partial.verifiedCount,1);
  assert.equal(requested.length,1);
  const checkpoint=await get('settings',job.id);
  assert.ok(checkpoint.expected[rows[0].sourceKey].proof);
  assert.equal(checkpoint.expected[rows[1].sourceKey].proof,undefined);
  await confirmReadingJob(a);
  assert.equal(requested.length,1);
  advance(8000);
  const reboot=await import('../extension/core/reading-batch.js?retry-only');
  const done=await reboot.confirmReadingJob(a);
  assert.ok(done.saved);
  assert.equal(done.verifiedCount,2);
  assert.deepEqual(requested,[[source(41),source(42)],[source(42)]]);
  for (const {sourceKey} of rows) {
    const {binding}=await get('settings',job.id+'|source|'+sourceKey);
    assert.equal(binding.completedChapter,'25');
    assert.equal(binding.resumeChapter,'19');
    assert.equal(binding.status,'completed');
    assert.equal(binding.rating,8);
  }
});

test('owner evidence must include the right work, revision, source and every exact observation',async t=>{
  const a=account('binding'),row=sample(43);
  const {sourceKey,trackingId,expected,outcome,view}=row;
  for (const change of [
    r=>{r.missing=true;},r=>{r.binding.mediaId=oid(900);},r=>{r.binding.trackingRevision=6;},
    r=>{r.binding.trackingId=oid(901);},r=>{r.rows[0].sourceKey=source(2);},r=>{r.rows.push(r.rows[0]);},
    r=>{r.observations[0].resumeUrl+='#changed';},r=>{r.observations[0].resumeChapter='15';},
    r=>{r.observations[0].observedAt=new Date(instant+1).toISOString();},r=>{r.rows[0].sourceRevision=null;},
  ]) {
    const copy=structuredClone(view);
    change(copy);
    await assert.rejects(verifyReadingBinding(a,outcome,expected,new Map([[sourceKey,copy]])));
  }
  let ownerId='someone-else',different=false;
  mockWebsite(t,async()=>Response.json({ownerId,items:[{...view,trackingId:different?oid(902):trackingId}]}));
  await assert.rejects(readInventoryBatch(a,[{trackingId,sourceKey}]),/owner/);
  ownerId=a.userId;
  different=true;
  await assert.rejects(readInventoryBatch(a,[{trackingId,sourceKey}]),/different/);
});

test('fresh closure reads later observation pages, holds stale capture or conflicting edition and never defaults a pending decision',async t=>{
  const a=account('cleanup'),owner=accountKey(a),row=sample(44);
  const {sourceKey,trackingId,event,view,local,tab}=row;
  const key='reading-batch|'+owner+'|source|'+sourceKey;
  await put('settings',{...local,id:key});
  let include=true;
  const calls=mockWebsite(t,async(route,options)=>{
    if (route==='/capabilities') return Response.json(capabilities);
    if (route==='/reading-inventory/readback') {
      assert.deepEqual(JSON.parse(options.body).items,[{sourceKey,trackingId}]);
      return Response.json({ownerId:a.userId,items:[{...view,observations:[],next:oid(505)}]});
    }
    assert.equal(route,'/reading-inventory/'+trackingId+'/sources/'+sourceKey+'/observations?after='+oid(505));
    return Response.json({trackingId,sourceKey,observations:include?[event]:[],next:null});
  });
  const check=async (archive='sample')=>(await verifiedReadingCleanup(a,[tab],archive)).get(tab.id);
  assert.match((await check('different')).reason,/capture/);
  assert.equal(calls.length,0);
  const proof=await check();
  assert.equal(proof.trackingId,trackingId);
  assert.equal(proof.pending,false);
  assert.equal(calls.length,3);
  include=false;
  assert.match((await check()).reason,/exact URL/);
  include=true;
  view.rows[0].resolution='ambiguous';
  assert.match((await check()).reason,/catalog decision/);
  view.rows[0].resolution='identified';
  view.rows[0].sourceRevision=0;
  assert.match((await check()).reason,/could not be verified/);
  view.rows[0].sourceRevision=2;
  local.binding.state='tentative';
  local.binding.workState=view.binding.workState='details-under-review';
  local.binding.resolution=view.rows[0].resolution='no-match';
  await put('settings',{...local,id:key});
  assert.equal((await check()).pending,true);
  await put('settings',{id:'saved-reading-progress|'+owner+'|'+sourceKey,sourceKey});
  assert.match((await check()).reason,/pending reading change/);
});

test('a live preview expires, cannot move to another owner or grant authority to a file, and rechecks protection and navigation',async t=>{
  const advance=clock(t),owner=accountKey(account('live'));
  const tabs=Array.from({length:8},(_,i)=>capture(100+i,chapter(101+i),i));
  const {memory,removed}=browser(t,tabs);
  const captured=await captureBrowser({mode:'all'},owner);
  const scope={action:'saved-reading'};
  let changed=false;
  const context={owner,evidence:async (selected,action,archiveId)=>{
    assert.equal(action,scope.action);
    assert.equal(archiveId,captured.id);
    return new Map(selected.map(item=>[item.id,{trackingId:oid(item.tabId),mediaId:oid(item.tabId+500),
      sourceKey:source(item.tabId),sourceRevision:1,revision:changed&&item.tabId===100?2:1,pending:item.tabId===101}]));
  }};
  const preview=()=>cleanupPreview(captured.id,scope,context);
  await assert.rejects(preview,/verified/);
  await saveArchive(captured.archive,true,{owner});
  const file=await saveArchive({...captured.archive,id:crypto.randomUUID()},true,{owner});
  await assert.rejects(cleanupPreview(file.id,scope,context),/verified/);
  let pending=await preview();
  assert.equal(pending.tabs.filter(t=>t.pendingMatch).length,1);
  await assert.rejects(closePreview(pending.token,scope.action,{...context,owner:'other'}),/account changed/);
  await assert.rejects(closePreview(pending.token,scope.action,context,[100]),/pending matches/);
  pending=await preview();
  advance(600001);
  await assert.rejects(closePreview(pending.token,scope.action,context),/fresh/);
  assert.equal(removed.length,0);
  pending=await preview();
  await noteCleanupNavigation({tabId:102,frameId:0});
  assert.deepEqual(memory.cleanupWatch.changed,[102]);
  changed=true;
  tabs[3].pinned=true;
  tabs[4].pendingUrl=chapter(500);
  tabs[5].groupId=20;
  tabs[6].title='Latest Games';
  const receipt=await closePreview(pending.token,scope.action,context);
  assert.deepEqual(removed,[107]);
  assert.equal(receipt.tabs.filter(row=>row.state==='skipped'&&row.reason).length,6);
  assert.equal(receipt.tabs.some(row=>row.tabId===101),false);
  assert.match(receipt.keptOpen.find(row=>row.tabId===101).reason,/not selected/);
  assert.equal(memory.cleanupPreview,undefined);
  await assert.rejects(closePreview(pending.token,scope.action,context),/fresh/);
});

test('F95 identity is numeric, host-bounded, credential free and independent of title',async()=>{
  const valid=[thread('00099101','synthetic-v0.9'),thread('99101','renamed')+'page-4?reader=1#post-91',
    'https://www.f95zone.com/threads/99101/'];
  for (const value of valid) {
    assert.equal(f95Thread(new URL(value))?.id,'99101');
    assert.equal(describe(value)?.key,'game:f95:99101');
  }
  const invalid=[
    'https://user:password@f95zone.to/threads/example.99101/',
    'https://f95zone.to/threads/user:password@other.99101/',
    'https://f95zone.to/threads/user%3Apassword%40other.99101/',
    'https://f95zone.to/threads/.99101/',
    'https://f95zone.to/threads/..99101/',
    'https://f95zone.to/threads/example.000/',
    'https://f95zone.to/threads/example.99101x/',
    'https://f95zone.to/threads/slug%2For-other.99101/',
    'https://f95zone.to/threads/a.99101/threads/b.99102/',
    'https://f95zone.to/search?redirect=/threads/example.99101/',
    'https://f95zone.to.example/threads/example.99101/',
    'https://f95zone.to:8443/threads/example.99101/',
    'https://f95zone.to/threads/example.9910123456789012/',
    'ftp://f95zone.to/threads/example.99101/',
  ];
  for (const value of invalid) {
    assert.equal(f95Thread(new URL(value)),null);
    assert.equal(describe(value),null);
  }
  assert.equal(discoverySource('game:f95:099101'),null);
  const urls=[...valid,thread(99102),thread(99103),thread(99104),thread(99105,'season-1'),thread(99106,'season-2')];
  const owner=accountKey(account('inbox'));
  const archive=makeArchive(urls.map((url,i)=>capture(210+i,url,i)));
  const saved=await saveInboxDiscoveries(archive,owner);
  assert.equal(saved.saved.length,6);
  assert.equal(saved.held.length,0);
  const first=await gameInbox(owner);
  assert.equal(first.length,6);
  const related=first.find(row=>row.entry.identities.includes('game:f95:99101'));
  assert.equal(related.entry.references.length,3);
  assert.ok(first.every(row=>!row.entry.following&&!row.tracking&&row.assessment.label==='Unknown'));
  await setGameState(related.entry.id,'dismissed',owner);
  const replay=await saveInboxDiscoveries(archive,owner);
  assert.deepEqual(replay.held,['game:f95:99101']);
  const second=await gameInbox(owner);
  assert.equal(second.length,6);
  assert.equal(second.filter(row=>matchesGameFilter(row,'ignored')).length,1);
  assert.equal(second.flatMap(row=>row.entry.references.flatMap(ref=>ref.captures)).length,urls.length);
  assert.ok(!JSON.stringify(gameDiscoveries(replay.saved)).includes('://'));
  assert.equal((await gameInbox(accountKey(account('other-inbox')))).length,0);
});

test('interests keep idempotency across uncertain responses, crash and owner switch, and read every page',async t=>{
  const tick=clock(t),a=account('interests'),other=account('other-interests'),owner=accountKey(a);
  const tabs=[capture(300,thread(99101)),capture(301,thread(99102),1),
    capture(302,thread(99102,'other-slug')+'page-2#post-46',2),capture(303,thread(99104),3)];
  const initial=makeArchive(tabs);
  browser(t,tabs);
  const job=await beginInterests(owner,initial.tabs);
  assert.equal(job.occurrences,4);
  assert.equal(job.count,3);
  assert.ok((await get('archives',job.archiveId)).liveCapture);
  const rows=['99101','99102','99104'].map((externalId,i)=>({externalId,id:oid(300+i),provider:'F95',
    revision:2,state:i?'watchlist':'installed',conflict:i===2,verified:!i,
    returnUrl:'https://f95zone.to/threads/'+externalId+'/',
    details:{links:tabs.filter(tab=>tab.url.includes('.'+externalId+'/')).map(tab=>tab.url)},
    trackingId:i?null:oid(400),mediaId:i?null:oid(401)}));
  const read=()=>({ownerId:a.userId,rows,next:null});
  const writes=[],commitKeys=new Set();
  let reads=0;
  const calls=mockWebsite(t,async(route,options)=>{
    if (route==='/capabilities') return Response.json(capabilities);
    if (options.method==='POST') {
      assert.equal(route,'/game-interests');
      const {content,confirmed,details}=JSON.parse(options.body);
      assert.ok(confirmed&&content.records.length===3&&!JSON.stringify(content).includes('://'));
      assert.deepEqual(details.map(row=>row.links),rows.map(row=>row.details.links));
      writes.push({key:options.headers['Idempotency-Key'],body:options.body});
      commitKeys.add(writes.at(-1).key);
      if (writes.length===1) throw Error('Timeout after commit');
      if (writes.length===2) return Response.json({},{status:429,headers:{'Retry-After':'60'}});
      return Response.json(read());
    }
    reads++;
    if (reads===1) throw Error('Connection closed while reading committed interests');
    if (route==='/game-interests') return Response.json({...read(),rows:rows.slice(0,1),next:'next-page'});
    assert.equal(route,'/game-interests?after=next-page');
    return Response.json({...read(),rows:rows.slice(1)});
  });
  assert.equal((await advanceInterests(a)).saved,0);
  assert.equal(await advanceInterests(other),undefined);
  assert.equal(calls.length,2);
  const reboot=await import('../extension/core/game-interests.js?restarted');
  tick(7000);
  const limited=await reboot.advanceInterests(a);
  assert.equal(limited.retryAt,Date.now()+60000);
  tick(59999);
  await advanceInterests(a);
  assert.equal(writes.length,2);
  tick(1);
  const pending=await advanceInterests(a);
  assert.equal(pending.done,false);
  assert.equal(pending.saved,0);
  assert.equal((await get('settings',interestId(owner,'game:f95:99102'))),undefined);
  tick(30000);
  const done=await reboot.advanceInterests(a);
  assert.ok(done.done);
  assert.equal(done.saved,1);
  assert.equal(done.tracked,1);
  assert.equal(done.held,1);
  assert.equal(writes.length,3);
  assert.equal(reads,3);
  assert.equal(commitKeys.size,1);
  assert.ok(writes.every(row=>row.key&&row.body===writes[0].body));
  const keys=rows.map(item=>'game:f95:'+item.externalId);
  const evidence=await freshInterestEvidence(a,keys);
  assert.equal(evidence.get(keys[1]).interestId,oid(301));
  assert.ok(!evidence.get(keys[0])&&!evidence.get(keys[2]));
  rows[1].state='ignored';
  assert.ok(!(await freshInterestEvidence(a,keys)).get(keys[1]));
  rows[1].state='watchlist';
  rows[1].revision=1;
  assert.ok(!(await freshInterestEvidence(a,keys)).get(keys[1]));
  assert.equal((await freshInterestEvidence(other,keys)).size,0);
});

test('a duplicate interest page, changed owner or contradictory claim cannot prove ownership',async t=>{
  const a=account('claims'),trackingId=oid(601),externalId='99101';
  const row={id:oid(602),provider:'F95',externalId,state:'watchlist',revision:1,conflict:false};
  let mode='owner';
  mockWebsite(t,async route=>{
    if (route.startsWith('/game-interests')) return Response.json({ownerId:mode==='owner'?'other':a.userId,rows:[row],
      next:route.includes('?')?null:'cursor'});
    const found={provider:'F95',domain:'GAME',externalId,verification:mode==='unverified'?'unverified':'verified'};
    return Response.json({trackingId,claims:route.includes('?')?[found]:mode==='conflict'?[found]:[],next:route.includes('?')?null:oid(603)});
  });
  await assert.rejects(readGameInterests(a),/confirm/);
  mode='repeated';
  await assert.rejects(readGameInterests(a),/ambiguous/);
  assert.equal(await accountGameSourceClaim(a,trackingId,externalId),'verified');
  mode='unverified';
  assert.equal(await accountGameSourceClaim(a,trackingId,externalId),'unverified');
  mode='conflict';
  await assert.rejects(accountGameSourceClaim(a,trackingId,externalId),/Ambiguous/);
});

test('grade, installation and update filters distinguish stale, incomparable and save-only evidence',()=>{
  const entry={kind:'game',identities:['game:f95:99101']};
  const assessment=(desktop,catalog)=>gameAssessment(entry,{'game:f95:99101':{desktop,catalog}});
  const copy={installed:true,version:'0.9',channel:'windows'};
  const release={latestVersion:'0.10',channel:'windows',checkedAt:new Date(instant).toISOString()};
  const current=assessment(copy,release);
  assert.equal(current.label,'Update');
  assert.equal(compareVersions('0.9','0.10'),1);
  assert.equal(compareVersions('0.10','Spring preview'),null);
  assert.equal(assessment(copy,{...release,stale:true}).label,'Installed');
  assert.match(assessment(copy,{...release,latestVersion:'preview'}).note,/Compare/);
  assert.equal(assessment(copy,{...release,channel:'linux'}).label,'Installed');
  const item={entry,assessment:current,tracking:{status:'planning',progress:0,rating:null},interest:{state:'interested'}};
  for (const filter of ['installed','unstarted','unrated','interested','update']) assert.ok(matchesGameFilter(item,filter));
  assert.ok(!matchesGameFilter(item,'uninstalled'));
  item.tracking.lastPlayedVersion={value:'0.9'};
  assert.ok(!matchesGameFilter(item,'unstarted'));
  for (const [i,grade] of ['S','A','B','C','D'].entries()) {
    item.tracking.rating=9-i;
    assert.equal(gameGrade(9-i),grade);
    assert.ok(matchesGameFilter(item,'grade-'+grade));
  }
  assert.ok(!matchesGameFilter(item,'unrated'));
  for (const rating of [10,8.5,4,0,undefined]) assert.equal(gameGrade(rating),undefined);
  item.assessment=assessment({installed:false,saveOnly:true},release);
  assert.ok(matchesGameFilter(item,'uninstalled'));
  assert.ok(matchesGameFilter({...item,release:{changed:true}},'update'));
  assert.match(item.assessment.note,/Save evidence only/);
  item.interest.state='unresolved';
  assert.ok(matchesGameFilter(item,'unresolved'));
});

test('reading filters keep observations distinct from completion and respect an explicit earlier position',()=>{
  const row={kind:'MANGA',status:'reading',resumeChapter:'50.5',chapter:'17',publication:'FINISHED'};
  for (const filter of ['current','50','finish']) assert.ok(readingView(row,filter));
  assert.equal(readingView(row,'100'),false);
  assert.equal(readingView({...row,status:'dropped'},'finish'),false);
  assert.equal(readingView({...row,kind:'GAME'},'50'),false);
  assert.ok(readingView({...row,progressUnit:'chapters',progressTotal:100},'100'));
  assert.ok(readingView({...row,status:'completed'},'rate'));
  assert.equal(readingView({...row,status:'completed',rating:8},'rate'),false);
  assert.ok(readingView({...row,provisional:true},'review'));
  const c=chapter(4),d=chapter(5);
  const resume=url=>({origin:new URL(url).origin,resumeUrl:url,resumeChapter:'14',observations:[{url,chapter:'14'}]});
  const a=resume(c),b=resume(d);
  assert.equal(matchingCapturedResume([a,b],'14'),null);
  b.selected=true;
  assert.equal(matchingCapturedResume([a,b],'14'),d);
  assert.equal(matchingCapturedResume([a,b],'15'),null);
  a.selected=true;
  assert.equal(matchingCapturedResume([a,b],'14'),null);
  b.selected=false;
  a.origin='https://different.example';
  assert.equal(matchingCapturedResume([a,b],'14'),null);
});

test('browser backup preview is read-only and scoped, excludes device authority, and cannot grant cleanup or queue writes',async()=>{
  const owner=accountKey(account('portable')),other=accountKey(account('portable-other'));
  const sensitive=origin+'/link#omnilist-code=discard-me';
  const archive=makeArchive([capture(701,chapter(701)),capture(702,sensitive,1),
    capture(703,'https://login:discard-me@reader.example/source',2),
    capture(704,chapter(704)+'?token=discard-me',3)]);
  assert.equal(archive.tabs.length,4);
  assert.ok(archive.tabs.slice(1).every(row=>!row.url&&row.omittedReason==='sign-in-link'));
  const untrusted=chapter(705)+'?auth_token=discard-me';
  assert.ok(!describe(untrusted));
  assert.ok(!JSON.stringify(importedArchive('url-list',[{links:[{url:untrusted,title:'discard-me'}]}])).includes('discard-me'));
  const record=await saveArchive(archive,true,{owner,liveCapture:true});
  const foreign=await saveArchive(makeArchive([capture(704,chapter(704))]),true,{owner:other});
  await put('receipts',{id:'owned-receipt',archiveId:record.id});
  await put('receipts',{id:'foreign-receipt',archiveId:foreign.id});
  assert.deepEqual((await libraryReceipts(owner)).map(row=>row.id),['owned-receipt']);
  const original={id:'portable',kind:'reading',title:'Unedited fixture',identities:['reading:example:77'],tags:[],aliases:[],
    account:{key:owner},progress:{completed:'4'},feedUrl:'https://reader.example/private?token=discard-me',
    references:[{url:chapter(701),chapter:'14'}]};
  await put('entries',original);
  await put('entries',{...original,id:'portable-other',account:{key:other}});
  await put('settings',{id:'sync|'+owner,scope:'discard-me'});
  await put('settings',{id:'preferences',trackOrigins:['https://never.example'],rules:[]});
  await put('settings',{id:'release-check|'+owner+'|portable',url:'discard-me',enabled:true});
  const id='reading-batch|'+owner+'|source|'+source(701);
  await put('settings',{id,root:series(701),originals:[{url:chapter(701)}],binding:{trackingId:oid(999)},
    lookupRoots:[series(701)],acquiredAt:instant,sourceEvidence:{metadata:{title:'discard-me'}}});
  await put('outbox',{id:original.id,accountKey:owner,operation:{key:'discard-me'}});
  await put('remote',{id:'cached',key:owner,scope:'discard-me'});
  const backup=JSON.parse(JSON.stringify(await backupLibrary(owner)));
  assert.equal(backup.data.entries.length,1);
  assert.equal(backup.data.archives.length,1);
  assert.equal(backup.data.receipts.length,1);
  assert.equal(backup.data.remote.length+backup.data.outbox.length,0);
  const serialized=JSON.stringify(backup);
  for (const value of ['discard-me','release-check','trackOrigins','portable-other','lookupRoots','binding']) assert.ok(!serialized.includes(value));
  await assert.rejects(restoreLibrary(backup,other),/account/);
  const altered=structuredClone(backup);
  altered.data.archives[0].archive.tabs[0].url=chapter(705);
  await assert.rejects(restoreLibrary(altered,owner),/checksum/);
  for (const [mutate,error] of [
    [data=>{data.entries[0].references[0].url='javascript:void(0)';},/entry/],
    [data=>{data.reviews.push({id:'malformed',rows:'unsafe'});},/review/],
    [data=>{Object.assign(data.receipts[0],{kind:'cleanup',startedAt:'fixture',tabs:{}});},/receipt/],
    [data=>{data.settings.find(row=>row.id===id).originals='unsafe';},/positions/],
    [data=>{data.settings.find(row=>row.id==='preferences').rules=[null];},/rules/],
  ]) {
    const corrupt=structuredClone(backup);
    mutate(corrupt.data);
    await assert.rejects(restoreLibrary(corrupt,owner,{preview:true}),error);
    await assert.rejects(restoreLibrary(corrupt,owner),error);
  }
  await transaction(['entries','archives','settings','outbox','receipts'],'readwrite',async store=>{
    await store('entries').delete('portable');
    await store('archives').delete(record.id);
    await store('settings').delete(id);
    await store('outbox').delete('portable');
    await store('receipts').delete('owned-receipt');
  });
  backup.data.outbox.push({id:'portable',accountKey:owner,operation:{key:'untrusted'}});
  backup.data.settings.push({id:'release-check|'+owner+'|other',url:'untrusted',enabled:true});
  const preview=await restoreLibrary(backup,owner,{preview:true});
  assert.equal(preview.added,4);
  assert.equal(await get('entries','portable'),undefined);
  assert.equal(await get('archives',record.id),undefined);
  assert.deepEqual(await restoreLibrary(backup,owner),preview);
  const restored=await get('archives',record.id);
  assert.ok(!restored.liveCapture&&!restored.verifiedAt);
  assert.equal(await get('outbox','portable'),undefined);
  assert.equal(await get('settings','release-check|'+owner+'|other'),undefined);
  assert.equal((await get('settings',id)).binding,undefined);
  assert.deepEqual(await restoreLibrary(backup,owner),{added:0,conflicts:[]});
  const copy=structuredClone(backup);
  copy.data.entries[0].id='another-id';
  const conflicts=await restoreLibrary(copy,owner);
  assert.ok(conflicts.conflicts.some(row=>row.store==='entries'));
  assert.equal(await get('entries','another-id'),undefined);
  assert.equal((await get('entries','portable')).progress.completed,'4');
});

test('authentication renewal cannot replay a request into a different account',async t=>{
  const a={...account('renewing'),renew:async()=>account('switched')};
  const calls=mockWebsite(t,async()=>Response.json({},{status:401}));
  await assert.rejects(readInventoryBatch(a,[{trackingId:oid(500),sourceKey:source(500)}]),/account changed/);
  assert.equal(calls.length,1);
  assert.equal(a.userId,'renewing');
});

test('progress awaits independent paginated proof, then keeps a newer Website choice and retains a rejected local link',async t=>{
  const tick=clock(t),a=account('progress'),owner=accountKey(a),row=sample(61);
  const {trackingId,mediaId,sourceKey}=row;
  const sourceId='reading-batch|'+owner+'|source|'+sourceKey;
  const id='saved-reading-progress|'+owner+'|'+sourceKey;
  const entryId='reading-progress-entry';
  const observation={resumeUrl:series(61)+'/chapter-15',resumeChapter:'15',observedAt:new Date(instant+1).toISOString()};
  const job={id,sourceId,sourceKey,trackingId,mediaId,key:crypto.randomUUID(),observation,
    baseTrackingRevision:7,baseSourceRevision:1,explicitChoice:true};
  await put('settings',{...row.local,id:sourceId,entryIds:[entryId],observations:[{url:chapter(61),chapter:'14'}]});
  await put('settings',job);
  const eventKey='saved-event',keys=[];
  const binding={...row.view.binding,trackingRevision:8,tracking:{...row.view.binding.tracking,resumeChapter:'15'}};
  const inventory={binding,rows:[{...row.view.rows[0],selected:true,sourceRevision:2,
    resumeUrl:observation.resumeUrl,progress:{resumeChapter:'15',observedAt:observation.observedAt}}]};
  let stale=false,matched=false;
  const calls=mockWebsite(t,async(route,options)=>{
    if (route==='/capabilities') return Response.json(capabilities);
    if (route.endsWith('/progress')) {
      keys.push(options.headers['Idempotency-Key']);
      if (stale) return Response.json({},{status:409});
      if (keys.length===1) return Response.json({},{status:429,headers:{'Retry-After':'40'}});
      return Response.json({sourceKey,binding,sourceRevision:2,eventKey,projected:true});
    }
    if (route.endsWith('?savedWorkRevision=1')) return Response.json(inventory);
    assert.ok(route.includes('/observations'));
    if (!route.includes('?')) return Response.json({trackingId,sourceKey,observations:[],next:oid(61)});
    return Response.json({trackingId,sourceKey,observations:[{...observation,eventKey:matched?eventKey:'different'}],next:null});
  });
  const retry=await syncSavedReadingProgress(a);
  assert.deepEqual(retry,['Reading progress awaits retry']);
  assert.equal((await get('settings',id)).retryAt,instant+40000);
  tick(39999);
  await syncSavedReadingProgress(a);
  assert.equal(calls.length,2);
  tick(1);
  await syncSavedReadingProgress(a);
  assert.equal((await get('settings',id)).accepted.eventKey,eventKey);
  assert.equal((await get('settings',sourceId)).binding.revision,7);
  assert.deepEqual(keys,[job.key,job.key]);
  matched=true;
  tick(13000);
  assert.deepEqual(await syncSavedReadingProgress(a),['Saved chapter verified']);
  assert.equal(keys.length,2);
  assert.equal(await get('settings',id),undefined);
  const location=(await get('settings',sourceId)).binding;
  assert.equal(location.revision,8);
  assert.equal(location.resumeChapter,'15');
  assert.equal(location.completedChapter,'25');
  assert.equal(location.rating,8);
  stale=true;
  const next={resumeUrl:series(61)+'/chapter-16',resumeChapter:'16',observedAt:new Date(instant+50000).toISOString()};
  await put('settings',{...job,baseTrackingRevision:8,baseSourceRevision:2,key:crypto.randomUUID(),observation:next});
  binding.trackingRevision=9;
  await syncSavedReadingProgress(a);
  assert.equal((await get('settings',id)).state,'conflict');
  const first=await reviewSavedReadingConflict(a,entryId,sourceKey);
  assert.equal(first.local.resumeChapter,'16');
  assert.equal(first.account.resumeChapter,'15');
  binding.trackingRevision=10;
  await assert.rejects(reviewSavedReadingConflict(a,entryId,sourceKey,first.review),/changed/);
  await assert.rejects(reviewSavedReadingConflict(account('other'),entryId,sourceKey),/Refresh/);
  const second=await reviewSavedReadingConflict(a,entryId,sourceKey);
  assert.ok((await reviewSavedReadingConflict(a,entryId,sourceKey,second.review)).retained);
  const result=await get('settings',sourceId);
  assert.equal(result.binding.revision,10);
  assert.equal(result.binding.resumeChapter,'15');
  assert.equal(result.binding.completedChapter,'25');
  assert.ok(result.observations.some(item=>item.url===next.resumeUrl&&item.chapter==='16'));
  assert.equal(await get('settings',id),undefined);
  assert.equal(keys.length,3);
});

test('two confirmed providers on one work give one account row, conflicting providers remain unresolved',async()=>{
  const owner=accountKey(account('multi'));
  const links=[{provider:'F95',externalId:'99101'},{provider:'ITCHIO',externalId:'sample/project'}];
  const entry={id:'multi-provider',kind:'game',account:{key:owner},title:'Sample',
    references:[],aliases:[],tags:[],progress:{},identities:['game:f95:99101','game:itch:sample/project']};
  await put('entries',entry);
  const remote=(id,refs)=>({id:'game-cache-'+id,key:owner,change:{id:oid(id),type:'tracking',revision:5,
    value:{rating:6,status:'completed',media:{id:oid(3000+id),kind:'GAME',externalRefs:refs}}}});
  await put('remote',remote(900,links));
  const [combined]=await gameInbox(owner);
  assert.equal(combined.tracking.rating,6);
  assert.equal(combined.conflict,false);
  await put('remote',remote(901,links.slice(1)));
  const [ambiguous]=await gameInbox(owner);
  assert.equal(ambiguous.tracking,undefined);
  assert.ok(ambiguous.conflict&&matchesGameFilter(ambiguous,'unresolved'));
});
