import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {accountKey} from '../extension/core/account-scope.js';
import {queueSavedReadingVisit} from '../extension/core/saved-reading-progress.js';
import {aniListUrl,browserArchive,digest,importedArchive} from '../extension/core/archive.js';
import {describe,normalizeRule} from '../extension/core/adapters.js';
import {compareTabs} from '../extension/core/reading-tabs.js';
import {resolveMangaKSeries} from '../extension/core/mangak-migration.js';
import {get,put} from '../extension/core/db.js';
import {readerReviewRows,planReview} from '../extension/core/library.js';
import {plannedEntry,readerEntry} from '../extension/core/reader-library.js';
import {readerPosition} from '../extension/core/reader-position.js';
import {accountWorks,cachedLinkedReading,readReadingShelf} from '../extension/core/linked-reading.js';
import {readDecisions} from '../extension/core/reading-decisions.js';
import {filterWorks,remaining} from '../extension/core/reading-views.js';
import {pathFor} from '../extension/reading-library-panel.js';
import {advanceReadingMatches,closeVerifiedReading,currentReadingPlan,parseReadingPosition,
  previewReadingMatches,previewVerifiedReading,readingCandidates} from '../extension/core/reading-review.js';

const site=process.env.OMNILIST_WEBSITE_SOURCE;
const oid=i=>String(i).padStart(24,'0');
const source=i=>String(i).padStart(64,'0');
const tab=(url,i)=>({id:i+1,windowId:999,groupId:-1,index:i,pinned:false,incognito:false,status:'complete',
  active:false,pendingUrl:null,title:'Chapter '+i,url});
const windows=[{id:999,type:'normal',incognito:false}];
const frame=urls=>browserArchive(urls.map(tab),[],windows,{},'disposable');
const catalog='https://anilist.co/manga/789/Hidden-Moon';
const root='https://mangak.io/hidden-moon';
const chapter=root+'/chapter-12';
const row={mediaId:oid(1),trackingId:oid(2),title:'Hidden Moon',kind:'MANGA',identified:true,status:'planning',
  resumeChapter:'12',sources:[{sourceKey:source(1),resolution:'identified',url:chapter,chapter:'12',sourceRevision:1,positions:[]}]};

test('MangaBuddy metadata comes from the converted MangaK series, retaining the private original',async t=>{
  const before=globalThis.chrome;
  t.after(()=>{globalThis.chrome=before;});
  globalThis.chrome={permissions:{contains:async()=>true},runtime:{getURL:()=> 'chrome-extension://test/'},
    webRequest:{onHeadersReceived:{addListener(){},removeListener(){}}}};
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    calls.push([url,opts.credentials]);
    const data={query:{slug:'hidden-moon'},props:{pageProps:{initialManga:{name:'The Lost Moon',
      slug:'hidden-moon',altNames:[{name:'Lunar Sky'}],authors:[{name:'Test Writer'}]}}}};
    return new Response('<script id="__NEXT_DATA__">'+JSON.stringify(data)+'</script>',{headers:{'Content-Type':'text/html'}});
  });
  const old=chapter.replace('mangak.io','mangabuddy.com');
  const [entry]=await readingCandidates('fixture',frame([old]),[],{entries:[],sources:[],edits:[],rules:[]});
  assert.deepEqual(calls,[[root,'omit']]);
  assert.equal(entry.capture.title,'The Lost Moon');
  assert.ok(entry.capture.aliases.includes('Lunar Sky'));
  assert.equal(entry.capture.source.resumeUrl,chapter);
  assert.equal(entry.originals[0].url,old);
  const scan={lookupMangaK:true};
  for (let i=0;i<2;i++) {
    const [direct]=await readingCandidates('fixture',frame([chapter]),[],{entries:[],sources:[],edits:[],rules:[],scan});
    assert.equal(direct.capture.title,'The Lost Moon');
    assert.equal(direct.capture.source.resumeUrl,chapter);
  }
  assert.equal(calls.length,1); // Manual preview reuses the automatic check.
  assert.equal(scan.requests,undefined);
});

test('a MangaK rate limit defers legacy tabs, while other readers continue',async t=>{
  const before=globalThis.chrome;
  t.after(()=>{globalThis.chrome=before;});
  globalThis.chrome={permissions:{contains:async()=>true},runtime:{getURL:()=> 'chrome-extension://test/'},
    webRequest:{onHeadersReceived:{addListener(){},removeListener(){}}}};
  const request=t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:429,headers:{'Retry-After':'120'}}));
  const scan={};
  const rows=await readingCandidates('retry',frame(['https://mangabuddy.com/first/chapter-10',
    'https://mangabuddy.com/second/chapter-1',chapter]),[],{entries:[],sources:[],edits:[],rules:[],scan,automatic:true});
  assert.equal(request.mock.callCount(),1);
  assert.equal(scan.deferred,2);
  assert.equal(scan.throttled,120000);
  assert.deepEqual(rows.map(row=>row.url),[chapter]);
});

test('only the exact saved chapter without an outstanding edit is selectable',()=>{
  const tabs=frame([chapter,root,root+'/chapter-13',chapter.replace('mangak.io','mangabuddy.com'),catalog]).tabs;
  const check=(shelf=[row],pending=new Set())=>compareTabs(tabs,shelf,[],pending).rows.filter(r=>r.proof).map(r=>r.url);
  assert.deepEqual(check(),[chapter]);
  const verified=compareTabs(tabs,[row],[],new Set(),new Map([[root,root]]));
  assert.equal(verified.rows.filter(r=>r.proof).length,2);
  assert.equal(verified.rows.at(-1).proof.target,chapter);
  assert.deepEqual(compareTabs([{...tabs[0],pinned:true}],[row],[],new Set()).rows.map(r=>r.reason),['Pinned or active tab']);
  assert.deepEqual(check(undefined,new Set([source(1)])),[]);
  assert.deepEqual(check([{...row,identified:false}]),[]);
  assert.deepEqual(check([row,{...row,sources:[{...row.sources[0],sourceKey:source(2)}]}]),[]);
});

test('two names redirected to the same MangaK page share progress and keep the old URLs',async()=>{
  const old='https://mangabuddy.com/old-name/chapter-10';
  const other='https://mangabuddy.com/alternate/chapter-11';
  const resolveSeries=url=>resolveMangaKSeries(url,async current=>current===root?
    {status:'resolved',root,evidence:{metadata:{title:'Hidden Moon'},aliases:[],creators:[]}}:{status:'redirect',root});
  const rows=await readingCandidates('fixture',frame([old,other,chapter,root]),[],{
    entries:[],sources:[],edits:[],rules:[],automatic:true,resolveSeries});
  assert.equal(rows.length,1);
  const [item]=rows;
  assert.equal(item.capture.source.resumeUrl,chapter);
  assert.deepEqual(item.capture.source.observations.map(p=>p.resumeChapter),['10','11','12']);
  assert.deepEqual(item.originals.map(o=>o.url),[old,other,chapter]);
  assert.ok(item.capture.aliases.includes('Old Name'));
  for (const target of [root,'https://mangak.io/login','https://other.example/title',chapter]) {
    const result=await resolveMangaKSeries(root,async()=>({status:'redirect',root:target}));
    assert.equal(result.status,target===root?'redirect-loop':'unsafe-redirect');
  }
});

test('AniList is metadata only, including stale imports, caches, mixed references and old reader rules',async t=>{
  const acct={origin:'https://hosted.example.test',userId:oid(23)},owner=accountKey(acct);
  const bad=normalizeRule({host:'reader.example',path:'^/manga/([^/]+)/([^/]+)$'});
  bad.host='anilist.co';
  for (const value of [catalog,'https://www.anilist.co.:443/manga/789','https://ANILIST.co/manga/1',
    'https://preview.anilist.co:444/manga/789/12']) {
    assert.ok(aniListUrl(value));
    assert.equal(describe(value,'Title',[bad]),null);
    assert.equal(readerPosition(value,'12'),false);
    assert.equal(parseReadingPosition(value,[bad]),undefined);
  }
  assert.throws(()=>normalizeRule(bad),/catalog/);
  assert.equal(aniListUrl('https://anilist.co.reader.example/chapter-1'),false);
  const local={id:'one',kind:'reading',personalStatus:'planning',title:row.title,references:[{url:catalog}],
    progress:{resumeUrl:catalog},identities:['catalog:ANILIST:MANGA:789']};
  assert.equal(plannedEntry(local),false);
  assert.equal(readerEntry(local),null);
  const mixed=readerEntry({...local,references:[...local.references,{url:chapter,chapter:'12'}]});
  assert.deepEqual(mixed.references,[{url:chapter,chapter:'12'}]);
  assert.equal(mixed.progress.resumeUrl,undefined);
  assert.equal(local.progress.resumeUrl,catalog);
  assert.deepEqual(frame([catalog,chapter]).tabs.map(item=>item.url),[chapter]);
  assert.equal(browserArchive([{...tab(chapter,0),pendingUrl:catalog}],[],windows,{},'disposable').tabs.length,0);
  assert.deepEqual(importedArchive('bookmarks',[{links:[{url:chapter},{url:catalog}]}]).tabs.map(item=>item.url),[chapter]);
  const archive=frame([chapter]);
  archive.tabs.push({...archive.tabs[0],url:catalog,id:'legacy'});
  assert.equal(planReview(archive,[],[bad]).length,1);
  assert.equal(readerReviewRows([{tabs:archive.tabs}])[0].tabs.length,1);
  assert.equal(archive.tabs.length,2);
  const [work]=accountWorks([row]);
  const legacy={...work.resume,url:catalog};
  await put('settings',{id:'linked-reading|'+owner,owner,works:[{...work,resume:legacy,positions:[legacy]}]});
  const cached=await cachedLinkedReading(owner);
  assert.equal(cached.works.length,1);
  assert.equal(cached.works[0].resume,null);
  assert.equal(cached.works[0].positions.length,0);
  t.mock.method(globalThis,'fetch',async()=>Response.json({ownerId:acct.userId,rows:[{
    batchId:oid(4),capture:{sourceKey:source(6),source:{resumeUrl:catalog}},
  }]}));
  assert.deepEqual(await readDecisions(acct),{errors:[],cards:[]});
});

test('a real chapter must match the reader, source, chapter and safe URL, including Webtoon, VIZ and owner rules',()=>{
  const webtoon='https://www.webtoons.com/en/action/sky-fire/episode-12/viewer?title_no=78&episode_no=13';
  assert.equal(parseReadingPosition(webtoon).chapter,'12');
  assert.equal(readerPosition(webtoon,'13',{series:'78'}),true);
  assert.equal(readerPosition(webtoon,'12',{series:'76'}),false);
  assert.equal(readerPosition(webtoon+'&episode_no=17','12'),false);
  assert.equal(readerPosition(webtoon.replace('/episode-12/viewer','/list'),'12'),false);
  assert.equal(readerPosition('https://www.viz.com/shonenjump/sky-fire-chapter-12/chapter/441?action=read','12'),true);
  assert.equal(readerPosition('https://www.viz.com/shonenjump/sky-fire-chapter-12/chapter/441?action=view','12'),false);
  for (const link of [root,chapter.replace('12','13'),chapter+'?token=secret','http://mangak.io/title/chapter-12',
    'https://reader.example/series/12','https://reader.example/series/abc','https://mangak.io/hidden-moon/chapter-13']) {
    assert.equal(readerPosition(link,'12'),false);
  }
  const custom='https://reader.example/title/sky-fire/12';
  const rule=normalizeRule({host:'reader.example',origin:'https://reader.example',path:'^/title/([^/]+)/([^/]+)/?$'});
  assert.equal(parseReadingPosition(custom,[rule]).value,custom);
  assert.equal(parseReadingPosition(custom),undefined);
  assert.equal(parseReadingPosition(chapter.replace('mangak.io','mangabuddy.com')).value,chapter);
  assert.equal(parseReadingPosition(chapter.replace('mangak.io','www.mangabuddy.com/manga')).value,chapter);
});

test('saved chapter, completed progress and published length are independent',()=>{
  const record=(chapter,index)=>({...row,trackingId:oid(index),resumeChapter:chapter,
    sources:[{...row.sources[0],chapter,url:root+'/chapter-'+chapter}]});
  const works=accountWorks([record('456',1),record('262-man-hater',2),{...record('181',3),chapterCount:260},
    {...record('204',4),chaptersRead:204}]);
  const hits=metric=>filterWorks(works,{minimum:200,metric,linked:true}).map(r=>r.work.trackingId).sort();
  assert.deepEqual(hits('saved'),[oid(1),oid(2),oid(4)]);
  assert.deepEqual(hits('read'),[oid(4)]);
  assert.deepEqual(hits('total'),[oid(3)]);
  const manual='https://manhuaus.com/manga/test-city/chapter-333/';
  assert.equal(parseReadingPosition(manual).chapter,'333');
  assert.equal(parseReadingPosition(manual+'?token=private'),undefined);
  assert.equal(parseReadingPosition(manual.replace('chapter-333','news')),undefined);
});

test('series pages are reader links without becoming progress or unlocking arbitrary URLs',()=>{
  const link={...row.sources[0],url:root,series:'hidden-moon',chapter:null};
  const make=source=>accountWorks([{...row,resumeChapter:null,sources:[source]}]);
  assert.equal(filterWorks(make(link),{linked:true,view:'planning',website:'mangak.io'}).length,1);
  assert.equal(make(link)[0].resume,null);
  for (const url of [catalog,root+'/chapter-6','https://example.com/hidden-moon',root+'-other']) {
    assert.equal(filterWorks(make({...link,url}),{linked:true}).length,0);
  }
});

test('account rows remain independent from links, alternate sites and derived chapter counts',()=>{
  const privateRow={trackingId:oid(3),mediaId:null,path:'/library#tracking-'+oid(3)};
  assert.equal(pathFor(privateRow),privateRow.path);
  for (const path of ['/library#tracking-'+oid(4),'/library?tracking='+oid(3),'//host.test/works/'+oid(3)]) {
    assert.equal(pathFor({...privateRow,path}),undefined);
  }
  const alternate='https://reader.example/hidden-moon/chapter-12';
  const first={...row,format:'MANGA',sources:[...row.sources,{...row.sources[0],sourceKey:source(2),url:alternate}],
    selectedSourceKey:source(2),favorite:true,chapterCount:12};
  const second={...row,identified:false,trackingId:oid(3),mediaId:null,sources:[],status:'reading',chaptersRead:10,
    chapterCount:12,publishedComplete:true,lastReadAt:'2026-12-01T12:00:00.000Z'};
  const works=accountWorks([first,second]);
  assert.equal(works.length,2);
  assert.equal(works[0].resume.url,alternate);
  assert.equal(works[0].positions.length,2);
  assert.equal(remaining(works[0]),null);
  assert.equal(remaining(works[1]),2);
  assert.equal(filterWorks(works,{view:'favorites'}).length,1);
  assert.equal(filterWorks(works,{view:'reading',linked:true}).length,0);
  assert.equal(filterWorks(works,{view:'completed'}).length,0);
  assert.equal(filterWorks(works,{view:'recent'})[0].work.trackingId,second.trackingId);
  assert.equal(filterWorks(works,{website:'mangak.io',group:true})[0].heading,'mangak.io · 1');
  assert.equal(filterWorks(works,{group:true}).length,2);
  assert.equal(filterWorks(works,{sort:'remaining'})[0].work.trackingId,second.trackingId);
  const exact={...row,selectedSourceKey:'exact:'+row.trackingId,sources:[{...row.sources[0],sourceKey:'exact:'+row.trackingId,
    url:'https://reader.example/title/book/12',origin:'https://reader.example',pattern:'^/title/([^/]+)/([^/]+)/?$',series:'book',
    positions:[{url:'https://alternate.example/title/book/12',chapter:'12'},{url:'https://alternate.example/title/other/12',chapter:'12'}]}]};
  assert.deepEqual(accountWorks([exact])[0].positions.map(p=>p.url),['https://reader.example/title/book/12','https://alternate.example/title/book/12']);
});

test('a dropped account page retries only that cursor, and throttling is passed through',async t=>{
  const acct={origin:'https://hosted.example.test',userId:oid(3)};
  const page={ownerId:acct.userId,accountList:true};
  const cursors=[];
  t.mock.method(globalThis,'fetch',async url=>{
    cursors.push(new URL(url).searchParams.get('after'));
    if (cursors.length===1) return Response.json({...page,rows:[row],next:row.trackingId});
    if (cursors.length===2) throw new TypeError('Failed to fetch');
    if (cursors.length===3) return Response.json({...page,rows:[]});
    return new Response(null,{status:429,headers:{'Retry-After':'60'}});
  });
  assert.deepEqual(await readReadingShelf(acct),[row]);
  await assert.rejects(readReadingShelf(acct),{status:429,retryAfter:'60'});
  assert.deepEqual(cursors,[null,row.trackingId,row.trackingId,null]);
});

test('a live MangaK visit advances the case-sensitive source captured by the scanner',async()=>{
  const url='https://mangak.io/titles/p29JQp8G-fixture/p2q3q34Y-chapter-20';
  const {parsed,recipe,root}=parseReadingPosition(url);
  const sourceKey=await digest([recipe.origin,parsed.key]);
  const owner='reader-visit';
  await put('settings',{id:'reading-batch|'+owner+'|source|'+sourceKey,root,
    binding:{sourceKey,revision:1,sourceRevision:1,observedAt:'2026-12-01T00:00:00Z'}});
  const visit={url,chapter:'20',observedAt:'2026-12-02T00:00:00Z'};
  assert.equal(await queueSavedReadingVisit(owner,{...visit,url:url.toLowerCase()}),false);
  assert.equal(await queueSavedReadingVisit(owner,visit),true);
  assert.equal((await get('settings','saved-reading-progress|'+owner+'|'+sourceKey)).observation.resumeChapter,parsed.chapter);
});

test('an older links-only page, a different owner or crossed tracking ID cannot replace the account list',async t=>{
  const acct={origin:'https://hosted.example.test',userId:oid(3)};
  const valid={ownerId:acct.userId,accountList:true,rows:[row]};
  let page=valid;
  t.mock.method(globalThis,'fetch',async()=>Response.json(page));
  assert.deepEqual(await readReadingShelf(acct),[row]);
  for (const changed of [{accountList:false},{ownerId:oid(5)},
    {rows:[{...row,sources:[{...row.sources[0],trackingId:oid(999)}]}]},{rows:[row,row]}]) {
    page={...valid,...changed};
    await assert.rejects(readReadingShelf(acct),/could not confirm/);
  }
});

test('review keeps unresolved positions out of the confident batch and only uses visible earlier captures',async()=>{
  const acct={origin:'https://hosted.example.test',userId:oid(44)},owner=accountKey(acct);
  const archive=frame([chapter,root+'/extra-bonus',catalog]);
  const entry={id:'entry',kind:'reading',title:'Blue Sky',references:[{url:'https://mangak.io/blue-sky/chapter-2'}]};
  const rows=await readingCandidates(owner,archive,[],{entries:[entry,{...entry,id:'another',account:{key:'different'},
    references:[{url:'https://mangak.io/other-owner/chapter-2'}]}],sources:[],edits:[],rules:[]});
  assert.equal(rows.length,2);
  const held=rows.find(row=>row.state==='held');
  assert.equal(held.positions,2);
  assert.equal(held.capture,undefined);
  assert.equal(rows.find(row=>row.state==='preview').title,'Blue Sky');
});

test('multi-page save survives a lost staging response, a stale match and recovery corruption without duplicating entries',
  {skip:!site,timeout:120000},async t=>{
    const req=createRequire(join(site,'package.json'));
    const {withSite,batches}=req('./server/tests/fixtures/recoverySite.cjs');
    const {seedReading}=req('./server/tests/fixtures/accountReading.cjs');
    const Entity=req('./server/models/catalogEntity');
    const Item=req('./server/models/mediaListItem');
    const Batch=req('./server/models/readingBatch');
    const original=globalThis.chrome;
    const session={},local={},removed=[];
    function storage(memory) {
      return {getKeys:async()=>Object.keys(memory),get:async key=>({[key]:structuredClone(memory[key])}),
        set:async obj=>Object.assign(memory,structuredClone(obj)),remove:async key=>{delete memory[key];}};
    }
    const samples=Array.from({length:54},(_,i)=>({title:'Morning Tide '+(i+1),status:'reading',progress:i+5,rating:7}));
    const urls=samples.map((_,i)=>'https://mangak.io/morning-tide-'+(i+1)+'/chapter-'+(i+6));
    const live=[...urls,'https://mangak.io/november-skies/chapter-7',catalog].map(tab);
    globalThis.chrome={runtime:{getURL:path=>'chrome-extension://synthetic/'+path},
      storage:{session:storage(session),local:storage(local)},windows:{getAll:async()=>windows},
      tabGroups:{query:async()=>[]},tabs:{query:async()=>structuredClone(live),remove:async id=>{
        const index=live.findIndex(item=>item.id===id);assert.ok(index>=0);removed.push(id);live.splice(index,1);
      }}};
    t.after(()=>{if(original) globalThis.chrome=original;else delete globalThis.chrome;});
    await withSite(async({account,getOrigin,calls})=>{
      const me=await account('multi-reader'),other=await account('foreign-reader');
      const connection={origin:getOrigin(),userId:me.owner,token:me.browser};
      const owner=accountKey(connection);
      const ids=await seedReading(me.owner,samples);
      const fetchReal=globalThis.fetch,requests=[];
      let disconnect=true;
      t.mock.method(globalThis,'fetch',async(url,options)=>{
        assert.equal(new URL(url).origin,getOrigin());
        const path=new URL(url).pathname;
        const result=await fetchReal(url,options);
        const payload=options.body?JSON.parse(options.body):undefined;
        requests.push({path,size:payload?.captures?.length,key:options.headers['Idempotency-Key']});
        if (disconnect&&path===batches) {
          disconnect=false;
          assert.equal(result.status,202);
          await result.body.cancel();
          throw Error('Simulated offline after stage');
        }
        return result;
      });
      const preview=await previewReadingMatches(connection);
      assert.equal(preview.rows.filter(row=>row.state==='ready').length,54);
      assert.equal(preview.rows.filter(row=>row.state==='unmatched').length,1);
      assert.deepEqual(requests.filter(item=>item.path===batches+'/preview').map(item=>item.size),[50,5]);
      assert.equal(await Batch.countDocuments({owner:me.owner}),0);
      assert.equal(removed.length,0);
      await assert.rejects(advanceReadingMatches(connection,{token:preview.token,mode:'save',selection:[]}),/changed/);
      await assert.rejects(advanceReadingMatches(connection,{token:preview.token,mode:'save',
        selection:[preview.rows.find(row=>row.state==='unmatched').sourceKey]}),/changed/);
      await Entity.updateOne({_id:ids[12].mediaId},{$inc:{identityRevision:1}});
      const save=()=>advanceReadingMatches(connection,{token:preview.token,mode:'save'});
      await assert.rejects(save,/Simulated offline/);
      assert.equal((await currentReadingPlan(owner)).task,'save');
      await assert.rejects(previewReadingMatches(connection),/interrupted/);
      await assert.rejects(advanceReadingMatches({...connection,userId:other.owner,token:other.browser},
        {token:preview.token,mode:'save'}),/changed/);
      let result;
      for (let i=0;i<40;i++) {
        result=await save();
        if (!result.task) break;
      }
      assert.equal(result.task,undefined);
      const writes=requests.filter(item=>item.path===batches);
      assert.deepEqual(writes.map(item=>item.size),[50,50,4]);
      assert.equal(writes[0].key,writes[1].key);
      assert.notEqual(writes[1].key,writes[2].key);
      assert.equal(await Batch.countDocuments({owner:me.owner}),2);
      assert.equal(result.saved,53);
      assert.match(result.rows.find(row=>row.state==='failed').reason,/changed/);
      assert.equal((await readDecisions(connection)).cards.length,0);
      const rows=await readReadingShelf(connection);
      assert.equal(rows.length,54);
      assert.equal(rows.filter(row=>row.sources.length===1).length,53);
      assert.equal(rows.find(entry=>entry.trackingId===ids[12].trackingId).sources.length,0);
      assert.equal(await Item.countDocuments({user:me.owner,rating:7,status:'reading',companionPrivate:true}),54);
      assert.equal(removed.length,0);
      const close=await previewVerifiedReading(connection,preview.token);
      assert.equal(close.tabs.length,53);
      assert.equal(close.tabs.some(tab=>tab.url===catalog||tab.url===urls[12]),false);
      const [backup]=Object.keys(local);
      const archive=await get('archives',local[backup].id);
      assert.equal(archive.archive.tabs.length,53);
      assert.ok(archive.verifiedAt&&archive.readingRecovery);
      local[backup].archive.tabs=[];
      await assert.rejects(closeVerifiedReading(connection,{token:preview.token,closeToken:close.token,
        selectedTabs:[close.tabs[0].tabId]}),/recovery copy/);
      assert.equal(removed.length,0);
      const another=await previewReadingMatches(connection);
      assert.equal(another.rows.filter(row=>row.state==='ready').length,54,
        'all previously bound sources and the formerly stale row must be selectable');
      const choice=another.rows.find(row=>row.state==='ready'&&row.title===samples[12].title);
      let selected=await advanceReadingMatches(connection,{token:another.token,mode:'save',selection:[choice.sourceKey]});
      while(selected.task) selected=await advanceReadingMatches(connection,{token:another.token,mode:'save'});
      assert.equal(selected.saved,1);
      assert.equal(selected.rows.filter(row=>row.state==='skipped').length,53);
      const one=await previewVerifiedReading(connection,another.token);
      assert.deepEqual(one.tabs.map(tab=>tab.url),[urls[12]]);
      assert.equal(removed.length,0);
      assert.equal(calls.length,0);
      assert.equal(requests.some(row=>row.path.includes('/enrichment')),false);
    });
  });
