import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import {accountKey} from '../extension/core/account-scope.js';
import {browserArchive,credentialUrl} from '../extension/core/archive.js';
import {cleanupPreview} from '../extension/core/browser.js';
import {websiteSupport} from '../extension/core/linked-account.js';
import {confirmedDetails,exactReturnLinks,f95Visit,gameDetails,privateNotes} from '../extension/core/private-links.js';
import {interestPlan} from '../extension/core/interest-plan.js';
import {gameCleanupEvidence} from '../extension/core/game-enrollment.js';
import {evidenceId,importGameEvidence} from '../extension/core/games.js';
import {advanceInterests,beginInterests,interestArchive,interestId,retryInterestsLater,stopInterests} from '../extension/core/game-interests.js';
import {compareLastRead,readAtLeast,readingView} from '../extension/core/reading-filters.js';
import {manualReadingEntry,pendingReadingLink,readingLinkCache,refreshReadingLinks,safeReaderUrl,saveReadingLink} from '../extension/core/reading-links.js';
import {all,get,put} from '../extension/core/db.js';
import {backupLibrary} from '../extension/core/transfer.js';
import {compareEditions,deferredSources,deferReadingChoice,manualEdition,personalEvidence,readingChoiceRevisions,
  rememberReadingChoice,reviewEvidence} from '../extension/core/reading-assistance.js';
import {approveReadingGroup,readingReviewSource} from '../extension/core/reading-batch.js';

const origin='http://127.0.0.1:5236';
const account=id=>({origin,token:'synthetic',userId:id});
const capability={available:true,libraryMode:'personal',deviceLink:true,linkHandoff:true,savedWork:{revision:1,
  readingBatch:true,readingReadback:{revision:1},privateReading:{revision:1},gameEnrollment:true,gameInterests:{revision:1,privateDetails:true,planToPlay:true}}};
const oid=n=>String(n).padStart(24,'0');
const root='https://f95zone.to/threads/game-name.99102/';
const counterpart='https://www.f95zone.com/threads/different-slug-v0-10.99102/?ref=fixture';
const deep=root+'page-3?view=posts#post-47';
const title='Synthetic Game [v0.10] [Synthetic Studio] | F95Zone';
const tab=(id,url,patch={})=>({id:String(id),tabId:id,url,title,windowId:9,groupId:-1,pinned:false,active:false,...patch});
const key='game:f95:99102';
const makePage=()=>({id:oid(51),provider:'F95',externalId:'99102',conflict:false,state:'watchlist',revision:2,
  returnUrl:'https://f95zone.to/threads/99102/',details:{links:[root,counterpart,deep],tags:['strategy']}});

function mock(t,handler) {
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const base=origin+'/api/companion/v1';
    assert.ok(url.startsWith(base+'/'));
    assert.equal(options.credentials,'omit');
    assert.equal(options.redirect,'error');
    const route=url.slice(base.length);
    if (route==='/capabilities') {
      assert.equal(options.headers.Authorization,undefined);
      return Response.json(capability);
    }
    return handler(route,options);
  });
}

test('personal builds reject a disposable origin and explain a hosted feature gap',()=>{
  assert.deepEqual(websiteSupport(capability,origin).missing,[]);
  assert.equal(websiteSupport({...capability,libraryMode:undefined},origin).canLink,false);
  const hosted=websiteSupport({available:true,deviceLink:true},null);
  assert.equal(hosted.canLink,true);
  assert.ok(added('saved-work revision 1')&&added('private F95 details')&&added('private reading links'));
  function added(name) {return hosted.missing.includes(name);}
  assert.equal(websiteSupport({deviceLink:true},null).canLink,false);
});

test('different hosts and slugs can share a survivor without collapsing another page or post',()=>{
  for (const suffix of ['page-2?page=3','post-8#post-9','?post=8&post=9','?reader=1&reader=2']) {
    assert.equal(f95Visit(root+suffix),null);
  }
  assert.ok(f95Visit(root+'post-8#post-8'));
  assert.equal(safeReaderUrl('https:reader.example.com/12'),null);
  assert.equal(safeReaderUrl('https://other.f95zone.to/threads/123/'),null);
  assert.equal(f95Visit(root).group,f95Visit(counterpart).group);
  assert.equal(f95Visit(root.replace('f95zone.to','f95zone.ninja')).group,f95Visit(root).group);
  assert.notEqual(f95Visit(root).group,f95Visit(deep).group);
  assert.notEqual(f95Visit(deep).group,f95Visit(deep.replace('47','48')).group);
  for (const url of [root+'?thread=99101',root+'?token=demo',root+'?redirect=reader',root+'?unknown=1',root+'unread',
    root+'login',root+'#next',root+'page-1/threads/99101/',root.replace('.to/','.to.invalid/')]) assert.equal(f95Visit(url),null);
  const details=gameDetails({title:'Fixture',sources:[{externalId:'99102'}]},[tab(1,root),tab(2,counterpart),tab(3,deep)],'2026-01-01T00:00:00.000Z');
  assert.deepEqual(details.links,[root,counterpart,deep]);
  assert.equal(details.title,'Synthetic Game');
  assert.equal(details.version,'0.10');
  assert.equal(details.developer,'Synthetic Studio');
  const page=makePage(),request={links:details.links,fields:{tags:['strategy']}};
  assert.ok(confirmedDetails(page,request));
  assert.ok(!confirmedDetails(page,{...request,fields:{tags:['missing']}}));
  page.details.links.pop();
  assert.ok(!confirmedDetails(page,request));
  page.returnUrl='https://f95zone.to/threads/99103/';
  assert.deepEqual(exactReturnLinks(page),[]);
  assert.throws(()=>privateNotes({title:'Download https://reader.example'}),/plain text/);
  assert.throws(()=>privateNotes({description:'Bearer demo'}),/plain text/);
});

test('one decision per tab distinguishes a known install, duplicate, special link, protected page and other ID',()=>{
  const tabs=[tab(1,root),tab(2,counterpart),tab(3,deep),tab(4,root.replace('99102','99103')),tab(5,root.replace('99102','99104')),
    tab(6,root,{title:'Latest Games'}),tab(7,root+'?thread=99101')];
  const plan=interestPlan(tabs,{current:true,observations:{'game:f95:99103':{desktop:{installed:true,copies:[{available:true}]}}}});
  assert.deepEqual([plan.occurrences,plan.threads,plan.installed,plan.copies],[7,3,1,1]);
  assert.deepEqual(plan.rows.map(row=>row.action),['Add to Plan to Play','Close extra copies','Add to Plan to Play',
    'Installed but missing account link','Add to Plan to Play','Review or keep open','Review or keep open']);
  assert.ok(plan.rows.every(row=>row.reason));
  const conflict=interestPlan(tabs.slice(0,2),{current:true,pages:{rows:[{...makePage(),conflict:true}]}});
  assert.ok(conflict.rows.every(row=>row.hold));
  const cached=interestPlan(tabs,{current:false});
  assert.ok(cached.rows.every(row=>row.action==='Review or keep open'));
});

test('manual read floors and order use activity only, preserving dates before scans and ignoring unknowns',()=>{
  const observed={kind:'reading',progress:{current:'207',lastRead:'2025-10-02T02:00:00Z'}};
  const newest={kind:'reading',progress:{current:'221',lastRead:'2026-12-01T02:00:00Z'}};
  const scan={kind:'reading',chapter:'810',progress:{latest:'910',current:'810'},progressTotal:810,
    references:[{chapter:'910',capturedAt:'2026-12-20T09:00:00Z'}]};
  assert.ok(readingView(observed,'current')&&!readingView(scan,'current'));
  for (const floor of ['10','50','100','200','207']) assert.ok(readAtLeast(observed,floor));
  assert.ok(!readAtLeast(observed,'207.5')&&!readAtLeast(scan,'10'));
  assert.ok(readAtLeast({progress:{completed:'Ch. 215.5'}},'215.4'));
  assert.ok(readAtLeast({savedReading:{completedChapter:'215'}},'200'));
  assert.deepEqual([scan,newest,observed].sort((a,b)=>compareLastRead(a,b,true)),[observed,newest,scan]);
  assert.deepEqual([scan,observed,newest].sort(compareLastRead),[newest,observed,scan]);
});

test('private positions reject credentials, mirrors, unrelated sources and local paths',()=>{
  assert.ok(safeReaderUrl('https://reader.example/chapter/200#panel-8'));
  for (const url of [root,'file:///tmp/example','http://localhost/private','http://127.0.0.1/read','https://reader.lan/page',
    'https://mega.nz/read','https://reader.example/download/chapter','https://user@reader.example/read',
    'https://reader.example/chapter#auth=fixture','https://reader.example/page?signature=demo',
    'https://reader.example/page?x=%26token%3Ddemo','https://reader.example/book.zip']) assert.equal(safeReaderUrl(url),null);
});

test('manual link retries the same committed request, checks all pages and never leaks across owners',async t=>{
  const a=account(oid(71)),other=account(oid(72)),owner=accountKey(a),url='https://reader.example/series/200#paragraph';
  const request={title:'Synthetic',url,chapter:'200',tags:['wuxia'],readAt:'2026-01-01T00:00:00.000Z'};
  const row={id:oid(81),revision:1,...request},past={...row,id:oid(82),url:url.replace('200','180')};
  const keys=[];
  let attempts=0,mode='valid';
  mock(t,async(route,options)=>{
    if (options.method==='POST') {
      keys.push(options.headers['Idempotency-Key']);
      assert.deepEqual(JSON.parse(options.body),request);
      if (keys.length===1) throw Error('Uncertain response');
      return Response.json({ownerId:a.userId,row});
    }
    if (route==='/reading-links') {
      if (++attempts===1) throw Error('Readback interrupted');
      return Response.json({ownerId:mode==='other'?other.userId:a.userId,rows:[past],next:'next-page'});
    }
    assert.equal(route,'/reading-links?after=next-page');
    return Response.json({ownerId:a.userId,rows:[mode==='repeat'?past:row],next:null});
  });
  await assert.rejects(saveReadingLink(a,request),/Uncertain/);
  assert.ok(await pendingReadingLink(owner));
  assert.equal(await pendingReadingLink(accountKey(other)),undefined);
  await assert.rejects(saveReadingLink(a,{...request,chapter:'215'}),/Retry/);
  await assert.rejects(saveReadingLink(a),/interrupted/);
  assert.equal(await readingLinkCache(owner),undefined);
  assert.equal((await saveReadingLink(a)).count,2);
  assert.equal(new Set(keys).size,1);
  assert.equal(keys.length,2);
  const prior=await readingLinkCache(owner);
  assert.equal(manualReadingEntry(prior.rows[1],owner).progress.resumeUrl,url);
  assert.equal(await readingLinkCache(accountKey(other)),undefined);
  assert.equal(await pendingReadingLink(owner),undefined);
  assert.ok(!JSON.stringify(await backupLibrary(owner)).includes('paragraph'));
  mode='other';
  await assert.rejects(refreshReadingLinks(a),/confirm/);
  mode='repeat';
  await assert.rejects(refreshReadingLinks(a),/ambiguous/);
  assert.deepEqual(await readingLinkCache(owner),prior);
});

test('an unlinked install, outstanding save or incomplete URL readback cannot authorize last-copy closure',async t=>{
  const a=account(oid(100)),owner=accountKey(a),page=makePage();
  const request={links:[root,deep],fields:{tags:['strategy']}};
  await put('settings',{id:interestId(owner,key),interestId:page.id,key,revision:2,request,state:'interested'});
  mock(t,async route=>{
    if (route==='/game-interests') return Response.json({ownerId:a.userId,rows:[page],next:null});
    assert.ok(route.startsWith('/sync?'));
    return Response.json({cursor:0,changes:[],hasMore:false});
  });
  const last=()=>gameCleanupEvidence(a,[key],'saved-interests');
  assert.ok(!(await last()).has(key));
  page.installation='installed';
  assert.ok(!(await last()).has(key));
  page.installation='unknown';
  page.details.links.pop();
  assert.ok(!(await last()).has(key));
  page.details.links.push(deep);
  await put('settings',{id:'game-interests|'+owner,chunks:[{content:{records:[{sources:[{externalId:'99102'}]}]}}]});
  assert.ok(!(await last()).has(key));
  await put('settings',{id:'game-interests|'+owner,chunks:[]});
  const evidence={format:'omnilist.game-evidence',version:1,records:[{source:{provider:'F95',externalId:'99102'},
    desktop:{installed:true,copies:[{available:true,version:'0.9',path:'omitted'}]}}]};
  await importGameEvidence(evidence,owner);
  assert.equal((await get('settings',evidenceId(owner))).observations[key].desktop.copies[0].path,undefined);
  await importGameEvidence({...evidence,records:[{source:evidence.records[0].source,catalog:{latestVersion:'0.10'}},
    {source:{provider:'F95',externalId:'99104'},desktop:{installed:false}}]},owner);
  assert.ok((await get('settings',evidenceId(owner))).observations[key].desktop.installed);
  assert.ok(!(await last()).has(key));
  assert.ok(!(await gameCleanupEvidence(a,[key],'duplicates')).has(key));
});

test('stopped retries leave an unresolved mark until a corrected request is verified',async()=>{
  const owner=accountKey(account(oid(144)));
  const record={sources:[{provider:'F95',externalId:'99102'}]};
  const job={id:'game-interests|'+owner,archiveId:'synthetic',chunks:[{key:'request-id',content:{records:[record]}}],held:0};
  await put('settings',job);
  await assert.rejects(stopInterests(owner,job.archiveId),/changed/);
  const delayed=await retryInterestsLater(owner,new Error('Temporarily offline.'));
  assert.ok(!delayed.paused&&delayed.retryAt>Date.now());
  const paused=await retryInterestsLater(owner,Object.assign(new Error('Conflict'),{status:409}));
  assert.ok(paused.paused);
  await assert.rejects(stopInterests(owner,'other'),/changed/);
  const result=await stopInterests(owner,job.archiveId);
  assert.ok(result.done&&result.stopped&&result.held===1);
  assert.equal((await get('settings',interestId(owner,key))).state,'unresolved');
  assert.equal((await get('settings',job.id+'|held|synthetic|request-id')).chunks.length,1);
  for (const name of ['_xfToken','csrf_token','signature','accessToken','password','sessionid']) {
    assert.ok(credentialUrl(root+'?'+name+'=fixture'));
  }
});

test('an archived stack stays protected, replay is inert and imported sessions cannot authorize closure',async t=>{
  const a=account(oid(150)),owner=accountKey(a),groups=[{windowId:9,id:1,title:'Latest Games'},
    {windowId:10,id:1,title:'Saved for later'}];
  const tabs=[{...tab(1,root),id:1,groupId:1,index:0},{...tab(2,counterpart),id:2,windowId:10,groupId:1,index:0},
    {...tab(3,deep),id:3,windowId:10,groupId:1,index:1},{...tab(4,'https://reader.example/read'),id:4,index:1}];
  const original=browserArchive(tabs,groups,[{id:9},{id:10}],{},'local-session');
  const archive=interestArchive(original);
  assert.equal(archive.tabs.length,3);
  assert.equal(archive.source.session,undefined);
  assert.equal(archive.source.previewOnly,true);
  const plan=interestPlan(archive.tabs,{groups:archive.groups,current:true});
  assert.ok(plan.rows[0].hold&&!plan.rows[1].hold&&!plan.rows[2].hold);
  assert.ok(interestPlan([tab(1,root),tab(2,counterpart)],{current:true,imported:archive}).rows
    .every(row=>row.action!=='Close extra copies'));
  const disputed=interestPlan(archive.tabs,{groups:[...groups,{windowId:10,id:1,title:'Other'}],current:true});
  assert.ok(disputed.rows.every(row=>row.hold));
  const requests=[];
  const page={...makePage(),state:'discovered',trackingId:oid(81),mediaId:oid(82),verified:true};
  page.details.links=[counterpart,deep];
  mock(t,async(route,options)=>{
    assert.equal(route,'/game-interests');
    if (options.method==='POST') requests.push(JSON.parse(options.body).details[0].links);
    return Response.json({ownerId:a.userId,rows:[page],next:null});
  });
  const intake=async()=>{
    const job=await beginInterests(owner,archive.tabs,null,[],archive);
    const saved=await advanceInterests(a);
    assert.ok(saved.done&&saved.tracked===1&&saved.held===1);
    return job.archiveId;
  };
  const id=await intake();
  assert.equal(await intake(),id);
  assert.deepEqual(requests,[[counterpart,deep],[counterpart,deep]]);
  const acquired=(await all('entries')).filter(row=>row.account?.key===owner);
  assert.equal(acquired.length,1);
  assert.equal(acquired[0].references.flatMap(item=>item.captures).length,2);
  const stored=await get('archives',id);
  assert.ok(stored.verifiedAt&&!stored.liveCapture&&stored.archive.source.previewOnly);
  await assert.rejects(cleanupPreview(id,{action:'saved-interests'},{owner}),/verified/);
});

function editionFixture(sourceKey) {
  const title='Fixture Horizon',alias='The Test Edition',kind='MANGA';
  const authors=[{name:'Fixture Writer',role:'author'},{name:'Fixture Press',role:'publisher'}];
  const url='https://anilist.co/manga/7654321';
  const source={resumeUrl:'https://reader.example.com/series/test/12.5',series:'test'};
  const capture={sourceKey,title,medium:kind,source,progress:{resumeChapter:'12.5'},creators:authors};
  const connectorChoices=[{choiceId:'west',identity:{aliases:[{title}],publication:{references:[
    {url},{url:'https://anilist.co/redirect?token=fixture'},{url:'https://other.example.com/manga/7654321'}]},
    externalRefs:[{provider:'ANILIST',externalId:'7654321'}]}}];
  const saved={sourceKey,trackingId:oid(60),mediaId:oid(90),trackingRevision:1,mediaRevision:3};
  const outcome={saved,state:'review',evidenceRevision:2,choicesComplete:true,choices:[
    {choiceId:'west',mediaId:oid(61),evidence:{kind,title:alias,creators:authors}},
    {choiceId:'east',mediaId:oid(62),evidence:{kind,title,creators:[{name:'Independent Author',role:'author'}]}}]};
  return {capture,connectorChoices,outcome,url};
}

test('assistance follows blind matching, respects disagreements, and resolves only unique known IDs and links',async()=>{
  const sourceKey='a'.repeat(64);
  const owner=accountKey(account(oid(66)));
  const {capture,connectorChoices,outcome,url}=editionFixture(sourceKey);
  const original=reviewEvidence(capture,connectorChoices);
  assert.equal(original.url,capture.source.resumeUrl);
  assert.deepEqual(original.connectors[0].urls,[url]);
  const {suggestion,choices}=compareEditions(outcome,original);
  assert.equal(suggestion,'west');
  assert.deepEqual(choices[0].reasons,['Matching alias','Matching author','Matching publisher']);
  assert.deepEqual(choices[1].conflicts,['Different author credits']);
  for (const input of ['7654321','ANILIST:7654321',url,oid(61),origin+'/reading/'+oid(61)]) {
    assert.equal(manualEdition(input,choices,origin).choiceId,'west');
  }
  assert.throws(()=>manualEdition(url+'?token=fixture',choices,origin),/No verified/);
  assert.throws(()=>manualEdition('7654321',[...choices,{refs:['KITSU:7654321'],urls:[]}],origin),/Several/);
  assert.equal(compareEditions({...outcome,choicesComplete:false},original).suggestion,null);
  assert.equal(compareEditions({...outcome,candidateCount:3},original).suggestion,null);
  assert.equal(compareEditions(outcome,original,{refs:['ANILIST:77']}).suggestion,null);
  assert.equal(compareEditions(outcome,{...original,medium:'MANHWA'}).suggestion,null);
  const simple={...original,creators:[]};
  assert.equal(compareEditions(outcome,simple).suggestion,null);
  assert.equal(compareEditions(outcome,simple,{refs:['ANILIST:7654321']}).suggestion,'west');
  const saved={...outcome.saved,mediaId:oid(61),providerRefs:[{provider:'ANILIST',externalId:'7654321'}]};
  const binding={state:'linked',workState:'identified',trackingId:saved.trackingId,mediaId:oid(61)};
  assert.equal(await rememberReadingChoice(owner,sourceKey,{...binding,mediaId:oid(62)},saved),false);
  assert.equal(await rememberReadingChoice(owner,sourceKey,binding,saved),true);
  const retained=await personalEvidence(owner,sourceKey);
  assert.equal(compareEditions(outcome,simple,retained).suggestion,'west');
  assert.equal(compareEditions(outcome,simple).suggestion,null);
  const other=accountKey(account(oid(67)));
  assert.equal((await personalEvidence(other,sourceKey)).decision,undefined);
  await deferReadingChoice(owner,sourceKey);
  assert.ok((await deferredSources(owner)).has(sourceKey));
  assert.ok(!(await deferredSources(other)).has(sourceKey));
  assert.equal(compareEditions(outcome,simple,await personalEvidence(owner,sourceKey)).suggestion,null);
  await deferReadingChoice(owner,sourceKey,false);
  assert.equal(compareEditions(outcome,simple,await personalEvidence(owner,sourceKey)).suggestion,'west');
});

test('group approval re-reads shortlist revisions, holds changed rows, and remembers only confirmed bindings',async t=>{
  const a=account(oid(71)),owner=accountKey(a),batchId=oid(72);
  const keys=['1','2','3','4','5'].map(value=>value.repeat(64));
  const requests=keys.map(sourceKey=>({sourceKey,batchId,choiceId:'west',revisions:readingChoiceRevisions(editionFixture(sourceKey).outcome)}));
  const id='reading-batch|'+owner;
  await put('settings',{id,revision:1,batchId,saved:true,receipt:{batchId,counts:{review:5}}});
  const posted=[];
  let selected;
  mock(t,async(route,options)=>{
    const session='/reading-batches/'+batchId;
    if (route.startsWith(session+'/sources/')) {
      const sourceKey=route.split('/').at(-1);
      const input=editionFixture(sourceKey);
      if (keys[1]===sourceKey) input.outcome.evidenceRevision++;
      if (keys[2]===sourceKey) input.outcome.choicesComplete=false;
      if (keys[3]===sourceKey) input.outcome.choices[0].evidence.kind='BOOK';
      return Response.json(input);
    }
    if (route===session+'/review') {
      const payload=JSON.parse(options.body);
      posted.push(payload.sourceKey);
      assert.equal(payload.choiceId,'west');
      const saved={...editionFixture(payload.sourceKey).outcome.saved,mediaId:oid(61),trackingRevision:2};
      selected=saved;
      return Response.json({trackingId:saved.trackingId,mediaId:saved.mediaId,state:'linked',saved});
    }
    if (route==='/reading-inventory/'+oid(60)+'?savedWorkRevision=1') {
      const {trackingId,trackingRevision,mediaId,sourceKey}=selected;
      return Response.json({binding:{mediaId,trackingId,trackingRevision,workState:'identified',tracking:{}},
        rows:sourceKey===keys[4]?[]:[{sourceKey,sourceRevision:1}]});
    }
    assert.equal(route,session);
    return Response.json({batchId,counts:{review:3}});
  });
  const original=await readingReviewSource(a,batchId,keys[0]);
  assert.equal(original.chapter,'12.5');
  await assert.rejects(approveReadingGroup(a,[requests[0],requests[0]]),/different sources/);
  const result=await approveReadingGroup(a,requests);
  assert.equal(result.approved,1);
  assert.equal(result.held,4);
  assert.deepEqual(posted,[keys[0],keys[4]]);
  assert.equal((await personalEvidence(owner,keys[0])).decision.mediaId,oid(61));
  for (const key of keys.slice(1)) assert.equal((await personalEvidence(owner,key)).decision,undefined);
});
