import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {accountKey,pullAccount} from '../extension/core/account.js';
import {readDecisions,decideReading,readReadingIssues} from '../extension/core/reading-decisions.js';
import {cachedLinkedReading,linkedWorks,linkedHistory,openLinkedReading,readReadingShelf,refreshLinkedReading,readingReview} from '../extension/core/linked-reading.js';
import {get,put} from '../extension/core/db.js';

const site=process.env.OMNILIST_WEBSITE_SOURCE;
const oid=i=>String(i).padStart(24,'0');
const source=i=>String(i).padStart(64,'a');
const url=n=>'https://mangak.io/synthetic-reader/chapter-'+n;
const account={origin:'https://hosted.example.test',userId:oid(10),token:'test-only'};
const sample={mediaId:oid(1),trackingId:oid(2),kind:'MANGA',title:'Test reader',identified:true,status:'reading',
  resumeChapter:'8',selectedSourceKey:source(1),sources:[{sourceKey:source(1),sourceRevision:1,resolution:'identified',
    url:url(8),chapter:'8',positions:[{url:url(12),chapter:'12'}]}]};

test('review distinguishes a missing catalog match from a matched series without a chapter',async()=>{
  const unknown={...sample,identified:false,sources:[{...sample.sources[0],resolution:'no-match'}]};
  const series={...sample,title:'Series only',trackingId:oid(9),resumeChapter:null,
    sources:[{sourceKey:source(9),resolution:'identified',positions:[]}]};
  const result=await readingReview(accountKey(account),{works:linkedWorks([unknown])},[unknown,series]);
  assert.deepEqual(result.queue.map(row=>row.title),[unknown.title]);
  assert.match(result.queue[0].reason,/No matching edition/);
});

test('linked works require a source and honor the selected exact chapter even when it is earlier',()=>{
  const rows=[sample,{...sample,mediaId:oid(3),sources:[]},{...sample,mediaId:oid(4),identified:false},
    {...sample,mediaId:oid(5),sources:[{...sample.sources[0],resolution:'ambiguous'}]},
    {...sample,mediaId:oid(6),sources:[{...sample.sources[0],url:'javascript:alert(1)'}]}];
  const [work,...rest]=linkedWorks(rows);
  assert.equal(rest.length,0);
  assert.equal(work.resume.url,url(8));
  assert.equal(work.positions.length,2);
  assert.equal(linkedWorks([{...sample,resumeChapter:'7'}])[0].resume,null);
  const route={...sample.sources[0],origin:'https://mangak.io',series:'synthetic-reader',pattern:'^/([^/]+)/chapter-([^/]+)/?$'};
  const corrected=linkedWorks([{...sample,resumeChapter:'7',sources:[route]}])[0];
  assert.equal(corrected.resume.url,url(7));
  assert.ok(corrected.positions.some(p=>p.url===url(8)));
  assert.equal(linkedWorks([sample,sample]).length,1);
});

test('only the matching current review points to Conflicts, incomplete or stale matches remain pending',async()=>{
  const owner=accountKey(account),sourceKey=source(1),batchId=oid(15);
  const rows=[{...sample,sources:[{...sample.sources[0],batchId,resolution:'ambiguous'}]}];
  const evaluate=current=>readingReview(owner,{works:[]},rows,new Map([[sourceKey,current]]));
  for (const stale of [undefined,oid(16)]) {
    const {pending,queue}=await evaluate(stale);
    assert.equal(pending,1);
    assert.equal(queue[0].conflict,false);
    assert.match(queue[0].reason,/incomplete/);
  }
  const {pending,queue}=await evaluate(batchId);
  assert.equal(pending,0);
  assert.equal(queue[0].conflict,true);
});

test('an offline upgrade can reuse only verified sources with the same current account, IDs, chapter and revision',async()=>{
  const owner=account.origin+'|'+oid(23),sourceKey=source(23),trackingId=oid(23),mediaId=oid(24);
  const binding={sourceKey,trackingId,mediaId,revision:7,state:'linked',resolution:'identified',workState:'identified',
    resumeUrl:url(8),resumeChapter:'8'};
  const saved={id:'reading-batch|'+owner+'|source|'+sourceKey,binding,observations:[{url:url(8),chapter:'8'},{url:url(10),chapter:'10'}]};
  const change={id:trackingId,type:'tracking',revision:7,value:{media:{id:mediaId,title:'Existing reader',kind:'MANGA'},
    resumeChapter:'8',status:'reading'}};
  await put('settings',{id:'sync|'+owner,lastCompleteAt:new Date().toISOString(),rebuilding:false});
  await put('remote',{key:owner,id:owner+'|tracking|'+trackingId,change});
  assert.equal(await cachedLinkedReading(owner),undefined);
  await put('settings',saved);
  assert.equal((await cachedLinkedReading(owner)).works[0].resume.url,url(8));
  assert.equal((await cachedLinkedReading(owner)).works[0].positions.find(position=>position.local).url,url(10));
  assert.equal(await cachedLinkedReading(account.origin+'|'+oid(24)),undefined);
  for (const patch of [{revision:6},{state:'tentative'},{resolution:'ambiguous'},{resumeChapter:'9'},{mediaId:oid(25)}]) {
    await put('settings',{...saved,binding:{...binding,...patch}});
    assert.equal(await cachedLinkedReading(owner),undefined);
  }
});

test('a submitted edition remains visible until the exact committed choice and saved source can be read back',async t=>{
  const user={...account,userId:oid(27)},batchId=oid(27),sourceKey=source(27),trackingId=oid(28),mediaId=oid(29);
  const capture={title:'Twinned Title',sourceKey,medium:'MANGA',source:{resumeUrl:url(8)},progress:{resumeChapter:'8'}};
  const choices=[1,2].map(i=>({choiceId:'choice-'+i,mediaId:oid(30+i),evidence:{title:capture.title,kind:'MANGA',creators:[]}}));
  const pending={batchId,capture,outcome:{state:'review',trackingId,mediaId,choices,choicesComplete:true,
    evidenceRevision:1,saved:{sourceKey,mediaRevision:1,trackingRevision:5,workState:'details-under-review'}}};
  const saved={sourceKey,trackingId,mediaId:choices[0].mediaId,mediaRevision:1,trackingRevision:6};
  const result={trackingId,mediaId:saved.mediaId,saved,state:'linked',resolution:'identified'};
  let posts=0,availability='missing';
  t.mock.method(globalThis,'fetch',async(target,options)=>{
    const path=new URL(target).pathname;
    if (path.endsWith('/library')) return Response.json({ownerId:user.userId,rows:posts?[]:[pending],unavailable:posts?0:1,next:null});
    if (path.endsWith('/review')) {
      posts++;
      assert.equal(JSON.parse(options.body).choiceId,choices[0].choiceId);
      return Response.json(result);
    }
    if (path.endsWith('/sources/'+sourceKey)) {
      if (availability==='missing') return Response.json({message:'Readback unavailable'},{status:503});
      return Response.json({capture,outcome:result,selectedChoice:choices[availability==='wrong'?1:0].choiceId});
    }
    if (path.endsWith('/reading-inventory/'+trackingId)) return Response.json({
      binding:{...saved,workState:'identified',tracking:{resumeChapter:'8'}},
      rows:[{sourceKey,sourceRevision:1,resolution:'identified',resumeUrl:url(8)}]});
    if (path.endsWith('/'+batchId)) return Response.json({batchId,counts:{review:0}});
    throw Error('Unexpected request '+path);
  });
  const {cards:[card],errors}=await readDecisions(user);
  assert.match(errors.join(' '),/1 changed edition/);
  assert.equal(card.type,'edition');
  await assert.rejects(decideReading(user,{...card,choice:choices[0].choiceId}),/Readback unavailable/);
  assert.equal((await readDecisions(user)).cards.length,0);
  assert.equal((await readReadingIssues(user)).cards[0].type,'verification');
  availability='wrong';
  assert.equal((await readDecisions(user)).cards.length,0);
  assert.equal((await readReadingIssues(user)).cards[0].type,'verification');
  availability='complete';
  assert.deepEqual(await readDecisions(user),{cards:[],errors:[]});
  assert.equal(posts,1);
});

test('hosted saved links page completely, fail on owner changes and retain only the last complete cache',async t=>{
  let invalid=false;
  const calls=[];
  t.mock.method(globalThis,'fetch',async(target,opts)=>{
    const path=new URL(target).pathname;
    calls.push(path);
    assert.equal(opts.credentials,'omit');
    if (path.endsWith('/observations')) return Response.json({sourceKey:source(1),trackingId:sample.trackingId,
      observations:[{resumeUrl:url(3),resumeChapter:'3'}]});
    assert.ok(path.endsWith('/reading-batches/library'));
    if (new URL(target).searchParams.get('after')) return Response.json({accountList:true,ownerId:invalid?oid(11):account.userId,rows:[],next:null});
    return Response.json({accountList:true,ownerId:account.userId,rows:[sample],next:oid(2)});
  });
  const {cache}=await refreshLinkedReading(account);
  assert.equal(cache.works.length,1);
  assert.equal(calls.length,2);
  assert.equal((await linkedHistory(account,sample.mediaId)).length,3);
  invalid=true;
  await assert.rejects(readReadingShelf(account),/could not confirm/);
  const cached=await cachedLinkedReading(accountKey(account));
  assert.equal(cached.works[0].positions.length,3);
  assert.equal(await cachedLinkedReading(account.origin+'|'+oid(11)),undefined);
  await assert.rejects(openLinkedReading(accountKey(account),sample.mediaId,{...cached.works[0].resume,url:url(5)}),/changed/);
  const failed=await readDecisions(account);
  assert.equal(failed.cards.length,0);
  assert.match(failed.errors[0],/Reading editions/);
  assert.equal(calls.some(path=>path.includes('enrichment')),false);
});

test('current sync and saved-progress conflicts show both values and verify selected changes on the real API',
  {skip:!site,timeout:70000},async()=>{
    const req=createRequire(join(site,'package.json'));
    const {withSite,api,batches}=req('./server/tests/fixtures/recoverySite.cjs');
    await withSite(async({account:makeAccount,getOrigin,send,restart})=>{
      const me=await makeAccount('panel-edits'),second=await makeAccount('panel-edits-second');
      const connection=()=>({origin:getOrigin(),userId:me.owner,token:me.browser});
      const owner=accountKey(connection());
      const sourceKey=source(3);
      const original={sourceKey,title:'Synthetic Direct 90',medium:'MANGA',status:'reading',
        source:{series:'synthetic-reader',resumeUrl:url(8),observations:[
          {resumeUrl:url(8),resumeChapter:'8',observedAt:'2026-12-01T20:00:00.000Z'},
          {resumeUrl:url(14),resumeChapter:'14',observedAt:'2026-12-01T19:00:00.000Z'},
        ]},progress:{resumeChapter:'8',completedChapter:'7',observedAt:'2026-12-01T20:00:00.000Z'}};
      const staged=await send(batches,me.browser,{savedWorkRevision:1,allowProviders:true,captures:[original]},202);
      const [outcome]=(await send(batches+'/'+staged.batchId+'/process',me.browser,{})).outcomes;
      assert.equal(outcome.state,'linked');
      const {mediaId,trackingId}=outcome;
      const id='synthetic-edit';
      const sourceId='reading-batch|'+owner+'|source|'+sourceKey;
      const inventory=()=>send(api+'/reading-inventory/'+trackingId+'?savedWorkRevision=1',me.browser);
      const remote=await inventory();
      await put('entries',{id,kind:'reading',title:original.title,aliases:[],identities:[],references:[],progress:{current:'8',completed:'7'},
        account:{key:owner,mediaId,trackingId,baseRevision:remote.binding.trackingRevision}});
      await pullAccount(connection());
      await put('settings',{id:sourceId,entryIds:[id],binding:{mediaId,trackingId,sourceKey,revision:remote.binding.trackingRevision,
        sourceRevision:remote.rows[0].sourceRevision},observations:[{url:url(8),chapter:'8'}]});
      const progressId='saved-reading-progress|'+owner+'|'+sourceKey;
      const position=n=>({id:progressId,state:'conflict',key:crypto.randomUUID(),sourceId,trackingId,mediaId,sourceKey,
        baseTrackingRevision:remote.binding.trackingRevision,baseSourceRevision:remote.rows[0].sourceRevision,
        observation:{resumeUrl:url(n),resumeChapter:String(n),observedAt:'2026-12-01T21:00:00.000Z'}});
      await put('settings',position(15));
      const [first]=(await readReadingIssues(connection())).cards;
      assert.equal(first.type,'position');
      assert.equal((await readDecisions(connection())).cards.length,0);
      assert.equal(first.local.resumeUrl,url(15));
      assert.equal(first.account.resumeUrl,url(8));
      await decideReading(connection(),{...first,choice:'local'});
      assert.equal((await inventory()).binding.tracking.resumeChapter,'15');
      assert.equal(await get('settings',progressId),undefined);
      await put('settings',position(16));
      const [later]=(await readReadingIssues(connection())).cards;
      await decideReading(connection(),{...later,choice:'remote'});
      assert.equal((await inventory()).binding.tracking.resumeChapter,'15');
      assert.ok((await get('settings',sourceId)).observations.some(item=>item.url===url(16)));
      const {cache}=await refreshLinkedReading(connection());
      assert.equal(cache.works[0].resume.url,url(15));
      assert.equal(cache.works[0].positions.find(item=>item.url===url(16)).local,true);
      assert.equal((await cachedLinkedReading(owner)).works[0].resume.url,url(15));
      const edit={id,status:'conflict',type:'tracking',accountKey:owner,desired:{rating:6},error:'Changed rating'};
      await put('outbox',edit);
      const [card]=(await readReadingIssues(connection())).cards;
      assert.equal(card.type,'sync');
      assert.equal((await readDecisions(connection())).cards.length,0);
      assert.equal(card.local.rating,6);
      assert.equal(card.account.rating,null);
      await send(api+'/mutations',me.browser,{type:'tracking',id:trackingId,baseRevision:card.review.revision,patch:{rating:4}});
      await assert.rejects(decideReading(connection(),{...card,choice:'local'}),/changed/);
      assert.equal((await inventory()).binding.tracking.rating,4);
      const [fresh]=(await readReadingIssues(connection())).cards;
      assert.equal(fresh.account.rating,4);
      await decideReading(connection(),{...fresh,choice:'local'});
      assert.equal((await inventory()).binding.tracking.rating,6);
      assert.equal(await get('outbox',id),undefined);
      await put('outbox',{...edit,desired:{rating:9}});
      const [conflict]=(await readReadingIssues(connection())).cards;
      await decideReading(connection(),{...conflict,choice:'remote'});
      assert.equal((await get('entries',id)).rating,6);
      assert.equal((await inventory()).binding.tracking.rating,6);
      assert.deepEqual(await readDecisions(connection()),{cards:[],errors:[]});
      assert.deepEqual(await readDecisions({origin:getOrigin(),userId:second.owner,token:second.browser}),{cards:[],errors:[]});
      await restart();
      assert.equal((await inventory()).binding.tracking.rating,6);
      assert.equal((await inventory()).binding.tracking.resumeChapter,'15');
    });
  });
