import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {cp,mkdir,mkdtemp,readFile,rm,unlink,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {connectTarget} from './devtools.mjs';
import {startReviewedReadingProxy} from './reader-proxy.mjs';

if (!process.env.MEVN_ROOT) throw Error('Set MEVN_ROOT to the saved-work Website checkout');
const root=path.resolve(process.env.MEVN_ROOT);
const site=path.resolve(process.env.OMNILIST_WEBSITE_PUBLIC??path.join(root,'server/public'));
const require=createRequire(path.join(root,'server/index.js'));
const flags=process.argv.slice(2);
if (flags.length>1 || flags.length&&!['--blind','--scale','--edges','--pilot-scale'].includes(flags[0])) throw Error('Expected --blind, --edges, --scale, --pilot-scale or no flags');
const edges=flags[0]==='--edges';
const pilotScale=flags[0]==='--pilot-scale';
const blind=edges||flags[0]==='--blind', scale=pilotScale||flags[0]==='--scale';
{
  // All server and browser-control fetches in every fixture must stay local.
  const originalFetch=globalThis.fetch;
  globalThis.fetch=(input,init)=>{
    const url=new URL(input instanceof Request?input.url:input);
    if (url.protocol!=='http:'||url.hostname!=='127.0.0.1') throw Error('Unexpected nonlocal fixture request');
    return originalFetch(input,{...init,redirect:'error'});
  };
}
const fixture=await mkdtemp(path.join(tmpdir(),'omni-import-'));
const extension=path.join(fixture,'extension'), artifacts=path.resolve('artifacts');
await mkdir(artifacts,{recursive:true});
await cp('extension',extension,{recursive:true});
process.chdir(fixture);
delete process.env.OMNILIST_ENV;
delete process.env.OMNILIST_READING_BATCH_ANILIST_AUTHORIZED;
Object.assign(process.env,{MONGOMS_RUNTIME_DOWNLOAD:'false',NODE_ENV:'test',
  ACCESS_TOKEN_SECRET:randomUUID(),REFRESH_TOKEN_SECRET:randomUUID(),
  OMNILIST_READING_BATCH_PROVIDERS:blind?'KITSU,MANGAUPDATES':'KITSU',OMNILIST_GAME_ENROLLMENT_PROVIDERS:''});
const express=require('express'), mongoose=require('mongoose');
const {MongoMemoryReplSet}=require('mongodb-memory-server-core');
const reader='https://mangak.io/';
const url=reader+'continuity/chapter-34?panel=2#resume';
const legacy='https://mangabuddy.com/earlier-route/chapter-34?panel=2#resume';
const baseline=edges?await import('./reading-edges.mjs'):blind?await import('./reading-ingestion.mjs'):null;
const frozen=blind?await baseline.freezeInputs(artifacts,root):null;
const sample=frozen?.urls??(scale?Array.from({length:700},(_,i)=>reader+'archive-'+(i+1)+'/chapter-12.5'):
  [legacy,url,url,reader+'fork/chapter-12.5',reader+'shelf',reader+'waiting/chapter-9',
    reader+'unavailable/chapter-3',reader+'pair/chapter-2',reader+'pair/chapter-special',...Array.from({length:51},(_,i)=>reader+'long-run/chapter-'+(i+1))]);
const pages=new Map(sample.map(u=>[u.split('#')[0],'<title>Disposable reader</title>']));
const titles=frozen?.titles??(scale?Object.fromEntries(sample.map((url,i)=>[new URL(url).pathname.split('/')[1],'Archive Coast '+(i+1001)])):
  {continuity:'Amber Continuity',fork:'Forked River',shelf:'Silent Shelf',waiting:'Pending Orchard',
    pair:'Lantern Pair',unavailable:'Returning Lantern','long-run':'Long Chronicle'});
const roots=[], stages=[], processes=[], readbacks=[], providers=[],requests=[];
let unavailable=true;
for (const [slug,name] of Object.entries(titles)) pages.set(reader+slug,async headers=>{
  if (headers['sec-fetch-dest']==='document') return '<title>Disposable root</title>';
  const root={slug,at:Date.now()};
  roots.push(root);
  if (scale) {
    await sleep(roots.length%100===0?225:20);
    root.served=Date.now();
  }
  if (edges) {
    await sleep(280);
    root.served=Date.now();
    return baseline.html(slug,frozen);
  }
  if (slug==='unavailable'&&unavailable) return {status:404,body:''};
  return '<script id="__NEXT_DATA__">'+JSON.stringify({query:{slug},props:{pageProps:{initialManga:{
    name,slug,genres:[{slug:'manga'}],
    altName:blind?frozen.aliases[slug]:'Alternate '+name,
    authors:blind?[]:[{name:'Synthetic Author'}],
  }}}})+'</script>';
});
pages.set(reader+'earlier-route',()=>({status:302,headers:{location:'/continuity'},body:''}));
if (blind&&!edges) {
  pages.set(reader+'unreachable',()=>({status:404,body:''}));
  // Exercise the reader's ID-bearing redirect on every synthetic series.
  for (const [i,slug] of Object.keys(titles).entries()) {
    const id='AbCd'+String(i).padStart(4,'0'), handle=id+'-'+slug;
    const landing='/titles/'+handle;
    const original=pages.get(reader+slug);
    pages.set(reader+slug,headers=>headers['sec-fetch-dest']==='document'?original(headers):
      {status:301,headers:{location:landing},body:''});
    pages.set(new URL(landing,reader).href,async headers=>{
      const html=await original(headers);
      const data=JSON.parse(html.split('>')[1].split('<')[0]);
      data.query.slug=handle;
      data.props.pageProps.mangaHsid=id;
      Object.assign(data.props.pageProps.initialManga,{id,url:landing});
      return '<script id="__NEXT_DATA__">'+JSON.stringify(data)+'</script>';
    });
  }
}
let profile=path.join(fixture,'first'), browser,control,panel,server,proxy,replica;
const targets=[];
async function until(work,label,ms=18000) {
  const end=Date.now()+ms;
  do {
    try {const result=await work(); if (result) return result;} catch {}
    await sleep(140);
  } while (Date.now()<end);
  throw Error('Timeout waiting for '+label);
}
const ev=(fn,arg,target=panel)=>target.evaluate('('+fn.toString()+')('+JSON.stringify(arg??null)+')');
const click=(selector,target)=>ev(selector=>{
  const el=document.querySelector(selector);
  if (!el?.getClientRects().length||el.disabled) throw Error('Unavailable '+selector);
  el.click();
},selector,target);
const text=selector=>ev(selector=>document.querySelector(selector)?.textContent,selector);
const active=()=>ev(async()=> (await (await import('./core/db.js')).all('settings')).find(x=>x.incremental&&x.archiveId));
const summary=async()=>{
  const reply=await ev(async()=>{
    const {message,currentOwnerKey}=await import('./ui.js');
    return message('manifest-receipt',{owner:await currentOwnerKey()});
  });
  return reply;
};
async function stop() {
  for (const socket of targets.splice(0)) socket.close();
  if (control) {
    await Promise.race([control.send('Browser.close').catch(()=>{}),sleep(1400)]);
    control.close(); control=null;
  }
  if (browser?.exitCode===null) {
    await Promise.race([once(browser,'exit'),sleep(4500)]);
    if (browser.exitCode===null) browser.kill();
  }
  await unlink(path.join(profile,'DevToolsActivePort')).catch(()=>{});
}
const email='synthetic@example.test', password=randomUUID();
async function launch(origin,signIn,session) {
  if (blind && (signIn||!session)) throw Error('Blind workflow requires the isolated fixture session');
  browser=spawn(process.env.VIVALDI_EXE??path.join(process.env.LOCALAPPDATA,'Vivaldi/Application/vivaldi.exe'),[
    '--headless=new','--user-data-dir='+profile,'--remote-debugging-port=0','--load-extension='+extension,
    '--disable-background-networking','--no-first-run','--disable-component-update','--disable-sync','--disable-quic',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--proxy-server=http://127.0.0.1:'+proxy.port,
    '--ignore-certificate-errors-spki-list='+proxy.spki,'about:blank'],{windowsHide:true,stdio:'ignore'});
  const debug=await until(async()=>'http://127.0.0.1:'+(await readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'debug listener');
  const list=()=>fetch(debug+'/json/list').then(r=>r.json());
  const attach=async pick=>{
    const info=await until(async()=>(await list()).find(pick),'disposable target');
    const socket=await connectTarget(info.webSocketDebuggerUrl);
    targets.push(socket);
    return socket;
  };
  control=await connectTarget((await (await fetch(debug+'/json/version')).json()).webSocketDebuggerUrl);
  await control.send('Browser.setDownloadBehavior',{behavior:'deny'});
  const worker=await until(async()=>(await list()).find(x=>x.type==='service_worker'&&x.url.endsWith('/worker.js')),'worker');
  panel=await attach(x=>x.url==='about:blank');
  await panel.send('Page.navigate',{url:new URL('panel.html',worker.url).href});
  if (session) {
    await ev(account=>chrome.storage.session.set({account}),session);
    await panel.send('Page.reload');
  }
  await until(async()=>/titles?/.test(await text('#recordCount')),'panel');
  await click('nav [data-view=settings]');
  if (signIn) {
    await until(async()=>(await text('#accountStatus')).includes('Offline'),'guest');
    await ev(()=>chrome.tabs.onCreated.addListener(tab=>{
      if (tab.pendingUrl?.includes('/link#')) window.handoff=tab.pendingUrl;
    }));
    await click('#connect');
    const link=await until(()=>ev(()=>window.handoff),'Website opening');
    assert.ok(link.startsWith(origin+'/link#omnilist-code='));
    // Vivaldi can detach a chrome.tabs.create target. Continue at its exact
    // handoff address in a disposable target and operate the actual Vite UI.
    const {targetId}=await control.send('Target.createTarget',{url:'about:blank'});
    const web=await attach(x=>x.id===targetId);
    await web.send('Page.navigate',{url:link});
    await until(()=>ev(()=>!!document.querySelector('#email'),null,web),'Website login');
    await ev(({email,password})=>{
      for (const [selector,value] of [['#email',email],['#password',password]]) {
        const field=document.querySelector(selector);field.value=value;
        field.dispatchEvent(new Event('input',{bubbles:true}));
      }
    },{email,password},web);
    await click('input[type=submit]',web);
    for (const label of ['Review connection','Allow connection']) await until(()=>ev(label=>{
      const button=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===label&&!b.disabled);
      if (button) {button.click();return true;}
    },label,web),label);
  }
  await until(async()=>{
    if ((await text('#accountStatus')).includes('Connected as')) return true;
    if (signIn) await ev(()=>{const b=document.querySelector('#deviceCheck');if (b?.getClientRects().length) b.click();});
  },'authenticated account');
}
const timings={};
try {
  replica=await MongoMemoryReplSet.create({replSet:{count:1}});
  assert.match(replica.getUri(),/^mongodb:\/\/127\.0\.0\.1:/);
  await mongoose.connect(replica.getUri());
  const app=express();
  const provider=require('./providers/readingCatalog');
  if (blind) {
    const original=provider.lookupReadingProviders;
    if (edges) await baseline.install(provider,providers,frozen,require);
    else require('./tests/fixtures/blindReadingProviders.cjs').install(provider,providers);
    assert.notEqual(provider.lookupReadingProviders,original);
  } else provider.lookupReadingProviders=async input=>{
    assert.deepEqual(input,{title:titles.waiting,providers:['KITSU']});
    providers.push(Date.now());
    return {state:'rate_limited',retryAfter:14,providers:[{provider:'KITSU',state:'rate_limited',retryAfter:14}]};
  };
  app.use((req,res,next)=>{
    const start=Date.now(),route=req.path;
    if (pilotScale&&route.startsWith('/api/')) requests.push({start,phase:route.endsWith('/capabilities')?'capabilities':'api'});
    if (blind && /login|register|device-link|refresh|^\/link/.test(route)) {
      frozen.authRequests++;
      return res.status(403).end();
    }
    if(edges&&route.endsWith('/process')) frozen.processing=route.split('/').at(-2);
    const reply=res.json.bind(res);
    res.json=body=>{
      const done=Date.now();
      if(edges&&route.endsWith('/process')) {
        frozen.processing=null;
        const row=body.outcomes?.find(r=>r.state==='review'&&r.choices?.length===2);
        if(row&&body.counts.queued) frozen.pending={id:body.batchId,title:row.choices[0].evidence.title,trackingId:row.trackingId};
      }
      if (route.endsWith('/reading-batches')&&req.method==='POST'&&res.statusCode===202) {
        stages.push({key:req.get('Idempotency-Key'),id:body.batchId,start,done});
        if (!scale&&!blind&&stages.length===1) return res.status(503).set('Retry-After','5').end();
      } else if (edges&&route.endsWith('/review')) frozen.replies.push({start,done,status:res.statusCode,trackingId:body.trackingId,mediaId:body.mediaId,roots:roots.length});
      else if (route.endsWith('/process')) processes.push({start,done});
      else if (route.includes('/reading-inventory/')) readbacks.push({start,done});
      return reply(body);
    };
    next();
  });
  if (!blind) app.use(express.static(site));
  app.get('/link',(_req,res)=>res.sendFile('index.html',{root:site}));
  app.use(require('./index.js'));
  server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin=process.env.OMNILIST_SITE_ORIGIN='http://127.0.0.1:'+server.address().port;
  const ready=require('./services/companionReadiness');
  await ready.initialize(mongoose.connection);
  assert.ok(ready.available());
  const User=require('./models/user/user'),Entity=require('./models/catalogEntity');
  const Batch=require('./models/readingBatch'),Item=require('./models/mediaListItem');
  const owner=await User.create({email,password:await require('bcrypt').hash(password,4),userName:'Reader Fixture',status:'OK'});
  const work=(title,description)=>({title,kind:'MANGA',titleKeys:[title.toLowerCase()],identityRevision:1,
    ...(description&&{publication:{editionDetails:{description}}})});
  const manifestPath=path.join(extension,'manifest.json');
  const manifest=JSON.parse(await readFile(manifestPath,'utf8'));
  manifest.host_permissions=[origin+'/*',reader+'*'];
  manifest.permissions.push('webRequest');
  manifest.optional_permissions=manifest.optional_permissions.filter(x=>x!=='webRequest');
  await writeFile(manifestPath,JSON.stringify(manifest));
  await writeFile(path.join(extension,'core/website.js'),'export const WEBSITE_ORIGIN='+JSON.stringify(origin)+';');
  await writeFile(path.join(extension,'reader-pacing.json'),JSON.stringify({source:reader.slice(0,-1),approvalRef:'isolated-fixture',
    minimumIntervalMs:50,burstRequests:null,burstPauseMs:0,adaptive:{initialIntervalMs:50}}));
  proxy=await startReviewedReadingProxy(fixture,pages);
  if (blind) {
    const device=await require('./models/companionDevice').create({owner:owner._id,clientId:'omnilist-browser',
      state:'active',sessionVersion:0,expiresAt:new Date(Date.now()+600000)});
    const session={origin,auth:'device',userId:owner.id,name:'Synthetic',
      token:require('./security/authenticateUser').generateAccessToken(owner,{deviceSessionId:device.id}),expiresAt:Date.now()+600000};
    await baseline.scan({Entity,Item,Batch,owner,session,launch,origin,ev,until,click,active,summary,
      frozen,proxy,roots,stages,processes,readbacks,providers,stop});

  } else if (scale) {
    await Entity.insertMany(Object.values(titles).map(title=>work(title)));
    await launch(origin,true);
    for(let i=0;i<sample.length;i+=8) {
      const ids=await ev(async urls=>Promise.all(urls.map(async url=>(await chrome.tabs.create({active:false,url})).id)),sample.slice(i,i+8));
      await until(()=>ev(async ids=>(await Promise.all(ids.map(id=>chrome.tabs.get(id)))).every(t=>t.status==='complete'&&!t.pendingUrl),ids),'fixture tabs');
      assert.equal(await ev(async ids=>(await Promise.all(ids.map(id=>chrome.tabs.discard(id)))).filter(tab=>tab.discarded).length,ids),ids.length);
      if (i%160===0) console.log('Prepared discarded fixture tabs',i+ids.length);
    }
    const before=proxy.hits.length, started=Date.now();
    await click('#scanSyncManifest');
    let bucket=0;
    const lag=[];
    await until(async()=>{
      const time=Date.now(), status=await text('#manifestStatus');
      lag.push(Date.now()-time);
      if (Math.floor(roots.length/100)>bucket) {
        bucket++;
        console.log('Capture',roots.length,'stages',stages.length,'wall',Date.now()-started);
      }
      await sleep(400);
      return status.includes('Reading save verified');
    },'scale account readback',600000);
    const receipt=await summary(),wallMs=Date.now()-started;
    assert.equal(receipt.summary.verifiedOccurrences,700);
    assert.equal(receipt.summary.unaccounted,0);
    assert.equal(roots.length,700);
    assert.equal(proxy.hits.length-before,700);
    assert.equal(await ev(async()=> (await chrome.tabs.query({discarded:true})).filter(t=>t.url.startsWith('https://mangak.io/')).length),700);
    assert.equal(await Item.countDocuments({user:owner._id}),700);
    assert.equal(await Batch.countDocuments(),stages.length);
    assert.equal(providers.length,0);
    const time=series=>series.reduce((total,x)=>total+x.done-x.start,0);
    const scan=(await active()).migration;
    const result={synthetic:true,seededLocalCatalog:true,liveTraffic:false,
      archived:receipt.summary.archived,excluded:receipt.summary.excluded,roots:roots.length,wakes:0,stages:stages.length,
      verified:receipt.summary.verifiedOccurrences,unaccounted:receipt.summary.unaccounted,wallMs,
      lastRootServedMs:roots.at(-1).served-started,firstStageMs:stages[0].done-started,
      slowResponses:roots.filter(x=>x.served-x.at>200).length,
      uploadMs:time(stages),processingMs:time(processes),readbackMs:time(readbacks),externalCalls:0,
      probeP95Ms:lag.sort((a,b)=>a-b)[Math.floor(lag.length*.95)],probeMaxMs:lag.at(-1),scan};
    const scaleResult=pilotScale?await (await import('./pilot-scale.mjs')).measureScale({
      sample,ev,until,summary,text,click,active,started,result,roots,proxy,stages,processes,readbacks,requests,providerCalls:providers,
      tracks:()=>Item.countDocuments({user:owner._id}),batches:()=>Batch.countDocuments(),
      observations:()=>require('./models/companion').ReadingObservation.countDocuments({owner:owner._id}),
    }):result;
    await writeFile(path.join(artifacts,pilotScale?'manifest-pilot-scale.json':'manifest-scale.json'),JSON.stringify(scaleResult,null,2)+'\n');
    console.log(JSON.stringify(scaleResult));
  } else {
    const prior=await Entity.create(work(titles.continuity));
    await Entity.create([work(titles.shelf),work(titles.pair),work(titles['long-run']),work(titles.unavailable)]);
    const choices=await Entity.create([work(titles.fork,'North edition'),work(titles.fork,'South edition')]);
    const login=await fetch(origin+'/api/login',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({email,password})});
    assert.ok(login.ok);
    const {accessToken}=await login.json();
    const seed=await fetch(origin+'/api/work-tracking/'+prior.id,{method:'PUT',headers:{
      'Content-Type':'application/json',Authorization:'Bearer '+accessToken},body:JSON.stringify({baseRevision:0,
        patch:{status:'reading',rating:8.5,resumeChapter:'chapter-34',completedChapter:'chapter-33'}})});
    assert.equal(seed.status,200);
    const priorBinding=(await seed.json()).binding;
    console.log('Connecting disposable Vivaldi to Website');
    await launch(origin,true);
    const ids=await ev(async urls=>Promise.all(urls.map(async url=>(await chrome.tabs.create({active:false,url})).id)),sample);
    await until(()=>ev(async ids=>(await Promise.all(ids.map(id=>chrome.tabs.get(id)))).every(t=>t.status==='complete'&&!t.pendingUrl),ids),'fixture inputs');
    const before=proxy.hits.filter(u=>u.includes('/chapter-')).length;
    await ev(()=>{document.querySelector('#readingBatchProviders').checked=true;});
    const start=Date.now();
    await click('#scanSyncManifest');
    await until(async()=>stages.length&&(await active())?.error,'accepted stage and lost acknowledgement');
    console.log('Restarting after first accepted stage');
    await stop(); await launch(origin,false);
    await until(async()=>providers.length&&(await summary()).rows.some(r=>r.catalog==='deferred'&&r.verified),'deferred owner readback',45000);
    const partial=await summary();
    assert.ok(partial.rows.some(r=>r.catalog==='review'&&r.choiceCount===2));
    assert.ok(partial.occurrences.some(r=>r.reason==='catalog-deferred'&&r.verified));
    assert.equal(stages[0].key,stages[1].key);
    assert.equal(stages[0].id,stages[1].id);
    assert.ok(stages[1].start>=stages[0].done+4900);
    const deadline=Date.parse(partial.rows.find(x=>x.catalog==='deferred').retryAt);
    assert.ok(deadline>Date.now());
    console.log('Restarting during provider cooldown');
    await stop(); await launch(origin,false);
    assert.equal(providers.length,1);
    const saved=await Entity.create(work(titles.waiting));
    await click('#importSummaryButton');
    await until(async()=>(await text('#importSummary')).includes('Choose edition'),'first actionable conflict');
    await click('#importSummary button[data-view=conflicts]');
    await until(()=>ev(()=>{
      const row=document.querySelector('#ingestConflicts section.review-row');
      return row?.querySelector('a')?.href.includes('/fork/chapter-12.5')&&row.querySelectorAll('.edition button').length===2;
    }),'review shows original source and both editions');
    await click('#ingestConflicts .form button');
    await until(async()=>(await text('#ingestConflicts [role=status]')).includes('0 suggested'),'ambiguous titles require an individual decision');
    await until(()=>ev(()=>{
      const defer=[...document.querySelectorAll('#ingestConflicts button')].find(b=>b.textContent==='Defer');
      if (!defer) return false;
      defer.click();return true;
    }),'defer for this profile');
    await until(async()=>(await text('#ingestConflicts [role=status]')).includes('1 deferred')&&
      !await ev(()=>document.querySelector('#ingestConflicts section.review-row')),'deferred source held');
    await click('#ingestConflicts .form input[type=checkbox]');
    await until(()=>ev(()=>{
      const reconsider=[...document.querySelectorAll('#ingestConflicts button')].find(b=>b.textContent==='Reconsider');
      if (!reconsider) return false;
      reconsider.click();return true;
    }),'reconsider deferred edition');
    await until(async()=>(await text('#ingestConflicts [role=status]')).includes('0 deferred'),'defer removed');
    await ev(id=>{
      const source=document.querySelector('#ingestConflicts .review-row');
      const field=source.querySelector('input[maxlength="2048"]');
      field.closest('details').open=true;
      field.value=id;
      field.parentElement.nextElementSibling.click();
    },choices[1].id);
    await until(()=>ev(()=>document.querySelector('#ingestConflicts .review-row details .edition')?.textContent.includes('South edition')),
      'manual ID resolves exactly one offered edition');
    await until(()=>ev(()=>[...document.querySelectorAll('#ingestConflicts button')].some(b=>{
      if (!b.closest('div').textContent.includes('South edition')) return false;
      b.click();return true;
    })),'edition choice');
    await until(async()=>(await summary()).rows.some(r=>r.mediaId===choices[1].id&&r.catalog==='linked'),'selected edition readback');
    await until(()=>ev(async mediaId=>{
      const {currentOwnerKey}=await import(chrome.runtime.getURL('ui.js'));
      const {transaction}=await import(chrome.runtime.getURL('core/db.js'));
      const prefix='edition-choice|'+await currentOwnerKey()+'|';
      const approvals=await transaction(['settings'],'readonly',stores=>stores('settings').prefixed(prefix));
      return approvals.length===1&&approvals[0].mediaId===mediaId&&Boolean(approvals[0].approvedAt);
    },choices[1].id),'owner approval retained after independent binding verification');
    await click('nav [data-view=settings]');
    await until(async()=>(await active())?.saved,'resume without restaging',48000);
    assert.ok(Date.now()>=deadline);
    const resumed=await summary();
    assert.ok(resumed.rows.some(r=>r.mediaId===saved.id));
    assert.equal(resumed.summary.continuations,1);
    assert.equal(resumed.summary.unaccounted,0);
    const beforeRetry=stages.length;
    unavailable=false;
    await click('#importSummaryButton');
    await until(async()=>(await text('#importSummary')).includes('Retry failed reader requests'),'targeted retry button');
    await ev(()=>[...document.querySelectorAll('#importSummary button')].find(b=>b.textContent.startsWith('Retry failed')).click());
    await until(async()=>stages.length>beforeRetry&&(await active()).saved,'reader retry and final readback');
    const beforeChoice=await summary();
    const pair=beforeChoice.occurrences.find(r=>r.key?.endsWith(':pair'));
    const longest=beforeChoice.occurrences.find(r=>r.key?.endsWith(':long-run'));
    assert.equal(longest.resumeChapter,'chapter-51');
    assert.ok(!longest.resumeChoiceNeeded&&!longest.completedChapter);
    assert.equal(pair.reason,'choose-position');
    assert.equal(pair.resumeChapter??null,null);
    await click('#importSummaryButton');
    await until(()=>ev(()=>{
      const summary=document.querySelector('#importSummary');
      const action=[...summary.querySelectorAll('article')].find(a=>a.textContent.includes(':pair'))?.querySelector('button');
      if (action?.textContent==='Choose position') {action.click();return true;}
      [...summary.querySelectorAll('button')].find(b=>b.textContent==='Next 20')?.click();
    }),'summary position action');
    await until(()=>ev(()=>{
      const candidate=[...document.querySelectorAll('#details[open] details .buttons')].find(x=>x.textContent.includes('Open chapter-2'));
      const button=candidate&&[...candidate.querySelectorAll('button')].find(b=>b.textContent==='Use as account resume');
      if (button) {candidate.closest('details').open=true;button.click();return true;}
    }),'choose an earlier captured chapter');
    await until(async()=>(await summary()).rows.some(row=>row.trackingId===pair.trackingId&&
      !row.resumeChoiceNeeded&&row.resumeChapter==='chapter-2'&&!row.completedChapter),'owner-verified position selection');
    await click('#closeDetails');
    const final=await summary();
    assert.equal(stages.length,beforeRetry+1);
    assert.equal(roots.filter(x=>x.slug==='unavailable').length,2);
    assert.equal(roots.length,8);
    assert.equal(final.summary.sources,7);
    assert.equal(final.summary.submitted,8);
    assert.equal(final.summary.verifiedRows,8);
    assert.equal(final.summary.verifiedOccurrences,sample.length);
    assert.equal(final.summary.unaccounted,0);
    assert.equal(final.summary.sharedEvents,2);
    assert.equal(final.occurrences.find(o=>o.key?.endsWith(':shelf')).suggestion,'Plan to Read');
    const priorRow=final.rows.find(r=>r.trackingId===priorBinding.trackingId);
    assert.deepEqual([priorRow.status,priorRow.rating,priorRow.completedChapter,priorRow.resumeChapter],['reading',8.5,'chapter-33','chapter-34']);
    assert.equal(await Item.countDocuments({user:owner._id}),7);
    assert.equal(await Batch.countDocuments(),new Set(stages.map(s=>s.id)).size);
    assert.equal(proxy.hits.filter(u=>u.includes('/chapter-')).length,before);
    const time=series=>series.reduce((total,x)=>total+x.done-x.start,0);
    Object.assign(timings,{wallMs:Date.now()-start,initialCaptureWindowMs:roots.at(-2).at-start,
      uploadMs:time(stages),processingMs:time(processes),ownerReadbackMs:time(readbacks),cooldownMs:deadline-providers[0]});
    console.log('Opening account with a second empty profile');
    await stop(); profile=path.join(fixture,'second'); await launch(origin,true);
    await click('nav [data-view=library]');
    await click('#library [data-view=accountLibrary]');
    await until(async()=>(await text('#accountLibraryRows')).includes(titles.continuity),'fresh account library');
    assert.equal(await ev(async()=> (await (await import('./core/db.js')).all('entries')).length),0);
    const recovery=async title=>{
      await until(()=>ev(title=>{
        const card=[...document.querySelectorAll('#accountLibraryRows article')].find(a=>a.querySelector('h3')?.textContent===title);
        const button=[...(card?.querySelectorAll('button')??[])].find(b=>b.textContent==='Show reading recovery');
        if (button) {button.click();return true;}
      },title),'reading recovery button');
    };
    for (const [title,destination] of [[titles.continuity,url],[titles.fork,reader+'fork/chapter-12.5'],[titles.shelf,reader+'shelf']]) {
      await recovery(title);
      await until(()=>ev(url=>{
        const link=[...document.querySelectorAll('a[data-recovery-original]')].find(a=>a.href===url);
        if (link) {link.click();return true;}
      },destination),'exact original in account');
      await until(()=>ev(async url=>(await chrome.tabs.query({})).some(t=>t.url===url&&t.status==='complete'),destination),'actual chapter reopen');
    }
    for (const [title,slug,count] of [[titles.pair,'pair',2],[titles['long-run'],'long-run',51]]) {
      await recovery(title);
      for (const label of ['Load saved positions',...(count>50?['More saved positions']:[])]) {
        await until(()=>ev(({title,label})=>{
          const card=[...document.querySelectorAll('#accountLibraryRows article')].find(a=>a.querySelector('h3')?.textContent===title);
          const button=[...card.querySelectorAll('button')].find(b=>b.textContent===label);
          if (button) {button.click();return true;}
        },{title,label}),'account observation history');
      }
      const expected=sample.filter(u=>u.startsWith(reader+slug+'/chapter-'));
      await until(()=>ev(expected=>{
        const links=new Set([...document.querySelectorAll('a[data-recovery-original]')].map(a=>a.href));
        return expected.every(url=>links.has(url));
      },expected),'all positions for '+slug);
      assert.equal(expected.length,count);
      if (slug==='pair') assert.equal(await ev(title=>{
        const card=[...document.querySelectorAll('#accountLibraryRows article')].find(a=>a.querySelector('h3')?.textContent===title);
        return card.textContent.includes('Account resume chapter chapter-2.');
      },title),true);
    }
    assert.equal(await Item.countDocuments({user:owner._id}),7);
    const result={synthetic:true,realWebsite:true,providerFixture:true,realVivaldi:true,profiles:2,restarts:2,
      acceptedBatches:new Set(stages.map(s=>s.id)).size,stageAttempts:stages.length,trackingItems:7,exactOpened:3,otherChapterChoices:53,
      duplicateTracking:0,chosenPositionReadBack:true,detail:final.summary,timings};
    await writeFile(path.join(artifacts,'manifest-website.json'),JSON.stringify(result,null,2)+'\n');
    console.log(JSON.stringify(result));
  }
} catch (error) {
  console.error({stages:stages.length,requests:roots.length,providerCount:providers.length,
    summaryControls:await ev(()=>[...document.querySelectorAll('#importSummary button,#details[open] button')].map(el=>el.textContent).slice(0,15)).catch(()=>null),
    statuses:await Promise.all(['#status','#manifestStatus','#readingBatchStatus'].map(id=>text(id).catch(()=>null))),
    summary:await summary().then(r=>r.summary).catch(()=>null)});
  throw error;
} finally {
  await stop();
  await proxy?.close();
  if (server) {server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  await mongoose.disconnect();await replica?.stop();
  process.chdir(artifacts);
  if (path.dirname(path.resolve(fixture))!==path.resolve(tmpdir())||!path.basename(fixture).startsWith('omni-import-')) throw Error('Unexpected fixture path');
  await rm(fixture,{recursive:true,force:true,maxRetries:5,retryDelay:300});
}
