import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createRequire} from 'node:module';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {WEBSITE_ORIGIN} from '../extension/core/website.js';
import {accountKey,accountGameHistory,readGameProof,readFreshGameTracking} from '../extension/core/account.js';
import {scanInbox,applyInbox,planInbox,closeInbox,resumeInbox,readInboxRecovery} from '../extension/core/game-inbox.js';
import {noteCleanupNavigation} from '../extension/core/browser.js';
import {get,put} from '../extension/core/db.js';

const site=process.env.OMNILIST_WEBSITE_SOURCE;
const storage=values=>({
  get:async()=>structuredClone(values),set:async v=>Object.assign(values,structuredClone(v)),
  remove:async k=>{delete values[k];},
});
function occurrence(id,thread,extra={}) {
  return {id,windowId:1,groupId:-1,index:id,title:'Personal title '+id,url:'https://f95zone.to/threads/title.'+thread+'/',
    incognito:false,pinned:false,active:false,status:'complete',...extra};
}
test('open thread counts stay separate from account and Desktop evidence across pages and failures',async t=>{
  const previous=globalThis.chrome;
  t.after(()=>{globalThis.chrome=previous;});
  const me={auth:'device',origin:WEBSITE_ORIGIN,userId:'a'.repeat(24)};
  const first=Array.from({length:1104},(_,i)=>occurrence(i+10,String(i+10000),{active:i===0}));
  const extra=first.slice(0,532).map((tab,i)=>occurrence(2000+i,String(i+10000),{windowId:2,
    url:tab.url.replace('/title.','/another-version.')}));
  const tabs=[...first,...extra];
  globalThis.chrome={runtime:{getURL:p=>'chrome-extension://fixture/'+p},
    storage:{session:storage({account:me}),local:storage({})},
    tabs:{query:async()=>structuredClone(tabs),remove:async()=>assert.fail('A scan cannot close any tabs')},
    windows:{getAll:async()=>[{id:1,type:'normal'},{id:2,type:'normal'}]},tabGroups:{query:async()=>[]}};
  const observed=[],batches=[];
  let syncRequests=0,accountRows=false;
  let failOne=false,offline=false,complete=false;
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const path=new URL(url).pathname;
    assert.equal(new URL(url).origin,WEBSITE_ORIGIN);
    if (offline) return Response.json({},{status:503});
    if (path.endsWith('/sync')) {syncRequests++;throw Error('Unexpected account replay');}
    const base={revision:1,ownerId:me.userId};
    if (path.endsWith('/desktop-inventory')) return Response.json({...base,complete,records:[],
      capturedAt:new Date().toISOString(),validUntil:new Date(Date.now()+290000).toISOString()});
    assert.ok(path.endsWith('/game-cleanup-evidence'));
    const {threads}=JSON.parse(options.body);
    assert.ok(threads.length<=100);
    observed.push(...threads);
    if (failOne&&threads.includes('10100')) return Response.json({},{status:503});
    if (accountRows) return Response.json({...base,rows:threads.map((thread,index)=>({
      thread,state:'tracked',verification:'verified',mediaId:thread.padStart(24,'a'),trackingId:thread.padStart(24,'b'),
      trackingRevision:1,visibility:'public',claimed:true,status:'planning',pageReady:true,version:'1.0',
      tracking:{progress:index%2,installedVersion:null,lastPlayedVersion:null},
    }))});
    return Response.json({...base,rows:threads.map(thread=>({thread,state:'missing'}))});
  });
  const scan=await scanInbox(me,{},progress=>batches.push(progress));
  assert.equal(syncRequests,0);
  assert.equal(batches.length,12);
  assert.deepEqual(batches.at(-1),{batch:12,batches:12,threads:1104});
  assert.equal(scan.tabs,1636);
  assert.equal(scan.games,1104);
  assert.deepEqual(scan.counts,{duplicates:532,tracked:0,installed:0,planning:1103,review:0,preserved:1});
  assert.equal(new Set(observed).size,1104);
  assert.equal(observed.length,1104);
  assert.equal(scan.comparison.coverage,'partial');
  assert.equal(scan.comparison.checked,1104);
  assert.equal(scan.comparison.accountMatches,0);
  assert.equal(scan.comparison.desktopMatches,0);
  assert.match(scan.rows[0].occurrences[0].protected,/Active tab/);
  assert.equal(scan.rows[0].occurrences[1].duplicateOf,10);
  assert.match(scan.rows[1].reason,/Desktop/);
  complete=true;
  failOne=true;
  const partial=await scanInbox(me);
  assert.equal(partial.comparison.checked,1004);
  assert.equal(partial.counts.planning,1003);
  assert.equal(partial.counts.review,100);
  assert.equal(partial.counts.duplicates,532);
  assert.match(partial.warnings.join(' '),/100 of 1104/);
  offline=true;
  const offlineScan=await scanInbox(me,{windowId:2});
  assert.equal(offlineScan.games,532);
  assert.equal(offlineScan.comparison.checked,0);
  assert.equal(offlineScan.counts.planning,0);
  assert.equal(offlineScan.counts.duplicates,0);
  assert.equal(offlineScan.counts.review,532);
  offline=failOne=false;
  accountRows=true;
  tabs.splice(507);
  observed.length=0;
  batches.length=0;
  const live=await scanInbox(me,{},progress=>batches.push(progress));
  assert.equal(live.comparison.accountMatches,507);
  assert.equal(live.counts.progress,253);
  assert.equal(live.counts.tracked,253);
  assert.equal(live.counts.preserved,1);
  assert.equal(observed.length,507);
  assert.equal(batches.length,6);
  assert.equal(syncRequests,0);
});

test('real Website and disposable Browser keep unverified, moved and protected tabs and verify durable My List enrollment',
  {skip:!site,timeout:90000},async t=>{
  const apiRequire=createRequire(join(site,'package.json'));
  const {withSite,api}=apiRequire('./server/tests/fixtures/recoverySite.cjs');
  const {rememberGameEvidence}=apiRequire('./server/services/gameCatalog');
  const {sourceIdentity}=apiRequire('./server/utils/gameInput');
  const originalFetch=globalThis.fetch;
  const originalChrome=globalThis.chrome;
  t.after(()=>{globalThis.fetch=originalFetch;globalThis.chrome=originalChrome;});
  await withSite(async ({account,restart,getOrigin,send})=>{
    const a=await account('inbox-first');
    const b=await account('inbox-second');
    await restart('',false,'http://127.0.0.1:1');
    const device=u=>({auth:'device',origin:WEBSITE_ORIGIN,userId:u.owner,token:u.browser});
    const me=device(a),second=device(b),session={account:me},local={},removed=[];
    let tabs=[occurrence(10,'8801'),occurrence(11,'8801',{windowId:2,url:'https://f95zone.com/threads/renamed-v0.3.8801/'}),
      occurrence(12,'8801',{url:'https://f95zone.to/threads/renamed.8801/page-3#post-888'}),
      occurrence(13,'8802'),occurrence(14,'8803'),occurrence(15,'8804'),occurrence(16,'8805'),
      occurrence(17,'8806',{groupId:3}),occurrence(18,'8807',{windowId:3}),occurrence(19,'8808',{incognito:true})];
    globalThis.chrome={
      runtime:{getURL:p=>'chrome-extension://fixture'+p},tabs:{query:async()=>structuredClone(tabs),
        remove:async id=>{removed.push(id);tabs=tabs.filter(tab=>tab.id!==id);}},
      storage:{session:storage(session),local:storage(local)},
      windows:{getAll:async()=>[{id:1,type:'normal'},{id:2,type:'normal'},{id:3,type:'popup'}]},
      tabGroups:{query:async()=>[{id:3,title:'Latest Games',windowId:1}]},
    };
    const attempts=[];
    globalThis.fetch=async (url,opt)=>{
      if (!String(url).startsWith(WEBSITE_ORIGIN+'/')) return originalFetch(url,opt);
      assert.match(getOrigin(),/^http:\/\/127\.0\.0\.1:\d+$/);
      if (url.endsWith('/imports')) {
        assert.doesNotMatch(opt.body,/Personal title|f95zone|[a-z]:\\/i);
        attempts.push(opt.headers['Idempotency-Key']);
      }
      return originalFetch(getOrigin()+url.slice(WEBSITE_ORIGIN.length),opt);
    };
    const row=(id,evidence={})=>({externalId:id,installed:false,saveOnly:false,played:false,ambiguous:false,...evidence});
    const playedAt=new Date(Date.now()-86400000).toISOString();
    const inventory=complete=>send(api+'/desktop-inventory',a.desktop,{revision:1,capturedAt:new Date().toISOString(),complete,
      records:[row('8802',{installed:true,played:true,playedAt,version:'0.9',playedVersion:'0.8'}),row('8805',{saveOnly:true})]},
      200,undefined,'PUT');
    const enroll=async id=>send(api+'/imports',a.browser,{savedWorkRevision:1,existing:'skip',rows:[{baseRevision:0,
      media:{title:'Test game',kind:'GAME',allowPublicPlaceholder:true,externalRefs:[{provider:'F95',domain:'GAME',externalId:id}]},
      patch:{status:'planning'}}]});
    const media=['8801','8802','8803','8806'].map(externalId=>({externalId,metadata:{
      threadId:externalId,threadUrl:sourceIdentity('F95',externalId).url,title:'Game '+externalId,
      currentVersion:'1.0',description:'Archived description'},fetchedVia:'fixture',schemaVersion:1}));
    await rememberGameEvidence('F95',media);
    const planned=await enroll('8801');
    assert.equal(planned.results[0].outcome.saved.tracking.visibility,'public');
    await enroll('8806');
    assert.equal((await enroll('8804')).results[0].outcome.state,'tentative');
    await inventory(false);
    const partial=await scanInbox(me);
    assert.deepEqual([partial.tabs,partial.games,partial.counts.duplicates],[8,6,1]);
    assert.equal(partial.rows.find(row=>row.thread==='8802').state,'installed');
    assert.equal(partial.rows.find(row=>row.thread==='8803').state,'untracked');
    assert.equal((await scanInbox(me,{windowId:1,groupId:3})).tabs,1);
    assert.equal((await scanInbox(me,{windowId:2})).tabs,1);
    assert.equal(removed.length+attempts.length,0);
    await inventory(true);
    const sc=await scanInbox(me);
    assert.equal(sc.rows.find(row=>row.thread==='8804').state,'review');
    assert.equal(sc.rows.find(row=>row.thread==='8803').state,'new');
    assert.equal(sc.rows.find(row=>row.thread==='8801').state,'tracked');
    assert.equal(Object.values(sc.counts).reduce((sum,n)=>sum+n,0),sc.tabs);
    const trackedOnly=await planInbox(me,{},['tracked'],['8801']);
    assert.deepEqual(trackedOnly.eligible.map(t=>t.tabId),[10]);
    assert.match(trackedOnly.kept.find(t=>t.tabId===11).reason,/duplicates was not selected/);
    const selected=['duplicates','tracked','planning','installed'];
    const plan=await planInbox(me,{},selected);
    assert.deepEqual(plan.save.map(s=>s.thread),['8802','8803']);
    assert.equal(await resumeInbox(me),null);
    assert.equal(attempts.length,0);
    let ready=await applyInbox(me,plan.token);
    assert.equal(ready.phase,'pending');
    await restart('',false,'http://127.0.0.1:1');
    await wait(Math.max(0,ready.retryAt-Date.now()+10));
    ready=await resumeInbox(me);
    assert.equal(ready.phase,'ready');
    assert.deepEqual(ready.eligible.map(row=>row.tabId),[10,11,13,14],JSON.stringify(ready.kept));
    assert.equal(removed.length,0);
    const getRows=()=>readFreshGameTracking(me);
    const tracked=await getRows();
    assert.equal(tracked.length,5);
    const installed=tracked.find(r=>r.value.media.externalRefs.some(s=>s.externalId==='8802'));
    assert.equal(installed.value.lastPlayedVersion.value,'0.8');
    assert.equal(installed.value.installedVersion.value,'0.9');
    assert.equal(installed.value.visibility,'public');
    assert.equal((await accountGameHistory(me,installed.id)).events.length,1);
    assert.equal((await readGameProof(second,['8801'])).get('8801').state,'available');
    assert.equal((await readGameProof(second,['8804'])).get('8804').state,'unverified');
    assert.equal((await readFreshGameTracking(second)).length,0);
    session.account=second;
    await assert.rejects(closeInbox(me,plan.token,[10]));
    await assert.rejects(readInboxRecovery(second,plan.archiveId));
    session.account=me;
    const recovery=await readInboxRecovery(me,plan.archiveId);
    const backup=local['gameRecovery|'+plan.archiveId];
    backup.archive.tabs[0].url='https://example.invalid/';
    await assert.rejects(closeInbox(me,plan.token,[10]));
    backup.archive=recovery;
    const item=await get('archives',plan.archiveId);
    await put('archives',{...item,checksum:'bad'});
    await assert.rejects(closeInbox(me,plan.token,[10]));
    await put('archives',item);
    await noteCleanupNavigation({tabId:13,frameId:0});
    tabs.find(t=>t.id===14).pinned=true;
    const closed=await closeInbox(me,plan.token,[10,11,13,14]);
    assert.deepEqual(closed.closed,[10,11],JSON.stringify(closed));
    assert.deepEqual(removed,[11,10]);
    assert.deepEqual(closed.kept.map(t=>t.tabId),[13,14]);
    for (const primary of [item,undefined]) {
      const recovery=await readInboxRecovery(me,plan.archiveId,primary);
      assert.deepEqual(recovery.tabs.map(t=>t.tabId),[10,11]);
    }
    await assert.rejects(closeInbox(me,plan.token,[10]));
    assert.equal((await getRows()).length,tracked.length);
    assert.equal(attempts.length,2);
    assert.ok(tabs.some(t=>t.id===12)&&tabs.some(t=>t.id===15)&&tabs.some(t=>t.id===17));
    assert.equal((await planInbox(me,{},['tracked'],['8802'])).eligible.length,0);
    const fresh=await planInbox(me,{},['progress'],['8802']);
    assert.equal(fresh.eligible.length,1);
    tabs.find(t=>t.id===13).url+='page-2';
    assert.deepEqual((await closeInbox(me,fresh.token,[13])).closed,[]);
    assert.equal((await readInboxRecovery(me,fresh.archiveId)).tabs.length,0);
    tabs.push(occurrence(20,'8812'),occurrence(21,'8812'));
    const duplicate=()=>planInbox(me,{},['duplicates'],['8812']);
    let copies=await duplicate();
    assert.deepEqual(copies.eligible.map(t=>t.tabId),[21]);
    tabs.find(t=>t.id===20).status='loading';
    assert.deepEqual((await closeInbox(me,copies.token,[21])).closed,[]);
    tabs.find(t=>t.id===20).status='complete';
    copies=await duplicate();
    assert.deepEqual((await closeInbox(me,copies.token,[21])).closed,[21]);
    assert.equal((await getRows()).length,tracked.length);
    assert.ok(tabs.some(t=>t.id===20));
    tabs.find(t=>t.id===14).pinned=false;
    const change=await planInbox(me,{},['tracked'],['8803']);
    const source=apiRequire('./server/models/entitySource');
    await source.updateOne({source:'F95',externalId:'8803'},{$unset:{lastSuccessAt:1}});
    assert.deepEqual((await closeInbox(me,change.token,[14])).closed,[]);
    assert.ok(tabs.some(t=>t.id===14));
    assert.ok(accountKey(me).includes(a.owner));

    // The first provider response defers enrollment. The second commits but
    // the extension loses the HTTP response. Restart between both retries.
    const network=[];
    const indexer=createServer((req,res)=>{
      const url=new URL(req.url,'http://127.0.0.1');
      network.push(url.pathname);
      res.setHeader('Content-Type','application/json');
      if (network.length===1) {
        res.writeHead(429,{'Retry-After':'1'});
        return res.end('{}');
      }
      if (url.pathname==='/fast') return res.end(JSON.stringify({'8813':1700000000}));
      if (url.pathname==='/full/8813') return res.end(JSON.stringify({name:'Recovered',version:'2.0',description:'Recovered page'}));
      res.writeHead(404);
      res.end('{}');
    }).listen(0,'127.0.0.1');
    t.after(()=>indexer.close());
    await once(indexer,'listening');
    const restartTest=()=>restart('',false,'http://127.0.0.1:'+indexer.address().port);
    await restartTest();
    await apiRequire('mongoose').connection.collection('gameProviderBudgets').updateOne({_id:'F95'},{$set:{nextAt:new Date(0)}});
    tabs.push(occurrence(22,'8813'));
    await send(api+'/desktop-inventory',a.desktop,{revision:1,capturedAt:new Date().toISOString(),complete:false,
      records:[row('8813',{installed:true,played:true,version:'1.1',playedVersion:'0.7',playedAt})]},200,undefined,'PUT');
    const queued=await planInbox(me,{},['installed'],['8813']);
    let next=await applyInbox(me,queued.token);
    assert.equal(next.phase,'pending');
    assert.equal(next.eligible.length,0);
    assert.equal((await readGameProof(me,['8813'])).get('8813').state,'unverified');
    assert.equal((await resumeInbox(me)).retryAt,next.retryAt);
    assert.deepEqual(network,['/fast']);
    const forward=globalThis.fetch;
    let lost=false;
    globalThis.fetch=async(url,opt)=>{
      const result=await forward(url,opt);
      if (url===WEBSITE_ORIGIN+api+'/imports'&&!lost) {
        lost=true;
        await result.arrayBuffer();
        throw Error('Lost reply');
      }
      return result;
    };
    for (let i=0;i<2;i++) {
      await restartTest();
      await wait(Math.max(0,next.retryAt-Date.now()+10));
      next=await resumeInbox(me);
      assert.equal(next.phase,i?'ready':'pending');
    }
    assert.equal(lost,true);
    assert.deepEqual(network,['/fast','/fast','/full/8813']);
    assert.equal(attempts.length,5);
    assert.notEqual(attempts[2],attempts[3]);
    assert.equal(attempts[3],attempts[4]);
    assert.deepEqual(next.eligible.map(row=>row.tabId),[22],JSON.stringify(next.kept));
    assert.equal((await getRows()).length,tracked.length+1);
    const proof=(await readGameProof(me,['8813'])).get('8813');
    assert.equal(proof.visibility,'public');
    assert.equal((await accountGameHistory(me,proof.trackingId)).events.length,1);
    assert.ok(tabs.some(t=>t.id===22));

    // Title changes, post copies and the updates index must not turn into
    // extra closable threads. A save trace alone has no play history.
    const post='https://f95zone.to/threads/previous-edition.8821/page-3#post-11';
    tabs=[occurrence(30,'8821'),occurrence(31,'8821',{url:post}),occurrence(32,'8821',{url:post}),
      occurrence(33,'8822'),occurrence(34,'8823'),occurrence(35,'8824'),
      occurrence(36,'8825',{url:'https://f95zone.to/sam/latest_alpha/'}),occurrence(37,'8826',{pinned:true})];
    await rememberGameEvidence('F95',['8821','8822','8823','8824','8826'].map(externalId=>({
      externalId,metadata:{threadId:externalId,threadUrl:sourceIdentity('F95',externalId).url,
        title:'Return to the Observatory '+externalId,currentVersion:'2.4',description:'An archived mystery.'},
      fetchedVia:'fixture',schemaVersion:1})));
    const publish=async (playedVersion='1.7')=>send(api+'/desktop-inventory',a.desktop,{revision:1,
      capturedAt:new Date().toISOString(),complete:false,records:[
        row('8821',{played:true,playedStatus:'completed',playedVersion,playedAt}),row('8822',{saveOnly:true}),
        row('8823',{played:true,ambiguous:true}),row('8826',{installed:true})]},200,undefined,'PUT');
    await publish();
    const later=await scanInbox(me);
    assert.equal(later.tabs,7);
    assert.equal(later.counts.duplicates,0);
    assert.equal(later.counts.preserved,3);
    assert.equal(Object.values(later.counts).reduce((a,b)=>a+b,0),later.tabs);
    assert.equal(later.rows.find(row=>row.thread==='8821').state,'played');
    assert.deepEqual(later.rows.filter(row=>row.state==='review').map(row=>row.thread),['8822','8823']);
    assert.deepEqual(later.rows.find(row=>row.thread==='8824').actions,['planning']);
    const changes=await planInbox(me,{},selected,['8821']);
    assert.deepEqual(changes.save.map(s=>s.thread),['8821']);
    await publish('1.8');
    assert.equal((await applyInbox(me,changes.token)).eligible.length,0);
    assert.equal((await getRows()).length,tracked.length+1);
    await publish();
    const prepare=await planInbox(me,{},selected,['8821']);
    const done=await applyInbox(me,prepare.token);
    assert.deepEqual(done.eligible.map(tab=>tab.tabId),[30],JSON.stringify(done.kept));
    assert.equal(done.eligible.length+done.kept.length,later.tabs);
    const played=(await getRows()).find(r=>r.value.media.externalRefs.some(s=>s.externalId==='8821'));
    assert.equal(played.value.status,'completed');
    assert.equal(played.value.visibility,'public');
    assert.equal(played.value.lastPlayedVersion.value,'1.7');
    assert.ok(!played.value.installedVersion);
    const history=await accountGameHistory(me,played.id);
    assert.equal(history.events.length,1);
    assert.equal(history.events[0].occurredAt,playedAt);
    const beforeHistoryCheck=globalThis.fetch;
    globalThis.fetch=async (url,opt)=>url.endsWith('/'+played.id+'/history')?
      new Response(JSON.stringify({trackingId:played.id,events:[],next:null}),{headers:{'Content-Type':'application/json'}}):
      beforeHistoryCheck(url,opt);
    const denied=await closeInbox(me,prepare.token,[30]);
    assert.deepEqual(denied.closed,[]);
    assert.match(denied.kept[0].reason,/history/);
    assert.equal(tabs.length,8);
    globalThis.fetch=beforeHistoryCheck;
    const choice=await planInbox(me,{},['planning'],['8824']);
    assert.deepEqual(choice.save.map(row=>row.thread),['8824']);
    const addedWithPartialInventory=await applyInbox(me,choice.token);
    assert.equal(addedWithPartialInventory.eligible.length,0);
    assert.match(addedWithPartialInventory.kept.find(row=>row.tabId===35).reason,/Saved to My List/);
    const retained=(await readGameProof(me,['8824'])).get('8824');
    assert.equal(retained.status,'planning');
    assert.equal(retained.visibility,'public');
    assert.ok(tabs.some(tab=>tab.id===35));
    const after=await scanInbox(me);
    assert.equal(after.rows.find(row=>row.thread==='8824').actions.includes('planning'),false);
    assert.equal((await getRows()).length,tracked.length+3);
    const {automaticStep,automaticStatus,startAutomatic}=await import('../extension/core/automatic-linking.js');
    const owner=accountKey(me);
    tabs=[occurrence(40,'8821'),occurrence(41,'8821',{url:'https://f95zone.to/threads/new-slug.8821/page-3'}),
      occurrence(42,'8825')];
    for (let run=0;run<2;run++) {
      await startAutomatic(owner,true,'games');
      for (let tick=0;tick<10;tick++) if (await automaticStep(me)===undefined) break;
      const state=await automaticStatus(owner);
      assert.equal(state.phase,'done',state.message);
      assert.deepEqual(state.issues,[]);
      const games=(await send(api+'/game-interests',a.browser)).rows;
      const saved=games.filter(r=>r.externalId==='8821');
      assert.equal(saved.length,1);
      assert.equal(saved[0].trackingId,played.id);
      assert.equal(saved[0].tracking.status,'completed');
      assert.deepEqual(saved[0].details.links,tabs.slice(0,2).map(t=>t.url));
      assert.equal(games.find(r=>r.externalId==='8825').tracking.status,'planning');
      assert.equal(tabs.length,3);
    }
  });
});
