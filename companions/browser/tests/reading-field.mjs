// Explicitly opt in with --live. No recording, fallback dataset, login flow or personal profile.
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import {createServer} from 'node:http';
import {connect} from 'node:net';
import {AsyncLocalStorage} from 'node:async_hooks';
import {existsSync,appendFileSync} from 'node:fs';
import {cp,mkdir,mkdtemp,readFile,writeFile,rename,rm,readdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as sleep} from 'node:timers/promises';
import {connectTarget} from './devtools.mjs';
import {describeMangaKCapture,mangaKLocator} from '../extension/core/mangak-migration.js';
import {parseReaderPacing} from '../extension/core/reader-pacing.js';
import {classify} from './reading-field-report.mjs';

const [mode,...extra]=process.argv.slice(2);
const associated=extra.includes('--associated'),snapshot=extra.includes('--catalog-index');
assert.ok(['--live','--preflight'].includes(mode)&&extra.every(x=>['--associated','--catalog-index'].includes(x)));
if(snapshot)assert.ok(existsSync(process.env.OMNILIST_MANGABAKA_INDEX??'')&&/^[a-f0-9]{64}$/.test(process.env.OMNILIST_MANGABAKA_SHA256??''));
const live=mode==='--live';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const read=async file=>JSON.parse(await readFile(file,'utf8'));
const browserRoot=resolve('.'), site=resolve(process.env.MEVN_ROOT), input=resolve(process.env.OMNILIST_WINDOW);
const require=createRequire(join(site,'server/index.js'));
const frozen=await readFile(join(input,'session.private.json'));
const inventory=await read(join(input,'preflight.json'));
assert.equal(sha(frozen),inventory.importArchiveSha256);
const urls=JSON.parse(frozen).tabs.map(t=>t.url);
assert.ok(urls.length>0);
assert.equal(new Set(urls).size,urls.length); // This frozen input contains distinct URLs.
const parsed=urls.map(url=>describeMangaKCapture(new URL(url)));
const roots=new Set(urls.map(url=>mangaKLocator(new URL(url)).root));
const pacing=parseReaderPacing(await read(join(input,'run93/reader-policy.json')));
assert.ok(pacing.minimumIntervalMs>=1000&&pacing.adaptive.maxRequests<=825&&pacing.adaptive.maxRequests>=roots.size);
// Short handles now require a server-supplied /titles/ hop. Only encountered
// redirects unlock this separate allowance; neither the rate nor retry reserve changes.
pacing.adaptive.titleRedirectLimit=roots.size;
parseReaderPacing(pacing);
const observations={occurrences:urls.length,legacy:urls.filter(x=>x.startsWith('https://mangabuddy.com/')).length,
  sourceRecords:new Set(parsed.map(t=>t.key)).size,chapterUrls:parsed.filter(t=>t.chapter).length,initialRoots:roots.size};
assert.equal(observations.occurrences,inventory.exactOriginalUrls);
assert.equal(observations.chapterUrls,inventory.originalUrlsWithChapter);
assert.equal(observations.sourceRecords,inventory.familySourceRecords);
assert.equal(observations.initialRoots,inventory.offlineConversion.uniqueInitialMangaKRoots);
const executable=process.env.VIVALDI_EXE??join(process.env.LOCALAPPDATA,'Vivaldi/Application/vivaldi.exe');
assert.ok(existsSync(executable)&&existsSync(process.env.MONGOMS_SYSTEM_BINARY));
const root=resolve('artifacts');
await mkdir(root,{recursive:true});
const dir=await mkdtemp(join(root,live?'field-live-':'field-preflight-'));
console.log('Evidence',dir);
const revision=cwd=>execFileSync('git',['rev-parse','HEAD'],{cwd,encoding:'utf8'}).trim();
const hashFiles=async (cwd,files)=>{
  const hashes=[];
  for (const file of files.sort()) hashes.push([file,sha(await readFile(join(cwd,file)))]);
  return sha(JSON.stringify(hashes));
};
const versions={browser:revision(browserRoot),website:revision(site),
  browserSHA:await hashFiles(browserRoot,(await readdir('extension',{recursive:true,withFileTypes:true}))
    .filter(d=>d.isFile()).map(d=>join(d.parentPath,d.name)).concat(['tests/reading-field.mjs','tests/reading-field-report.mjs'])),
  websiteSHA:await hashFiles(site,['routes/api/readingBatches','services/readingBatch','services/readingBatchCatalog',
    'services/readingResolution','services/readingBatchProviders','providers/readingCatalog','utils/readingTitle',
    'utils/readingBatchInput'].map(file=>'server/'+file+'.js'))};
const save=(file,data)=>writeFile(join(dir,file),JSON.stringify(data,null,2)+'\n',{flag:'wx'});
const writeProgress=async data=>{
  await writeFile(join(dir,'pending.json'),JSON.stringify(data,null,2)+'\n');
  await rename(join(dir,'pending.json'),join(dir,'progress.json'));
};
const work=await mkdtemp(join(tmpdir(),'omni-reading-field-'));
const extension=join(work,'extension'), profile=join(work,'profile');
await cp('extension',extension,{recursive:true});
process.chdir(work);
for (const k of ['MONGODB_URI','OMNILIST_ENV','OMNILIST_READING_BATCH_ANILIST_AUTHORIZED','OMNILIST_SITE_ORIGIN']) delete process.env[k];
Object.assign(process.env,{MONGOMS_RUNTIME_DOWNLOAD:'false',NODE_ENV:'test',ACCESS_TOKEN_SECRET:randomUUID(),
  OMNILIST_READING_BATCH_MANGAUPDATES_DETAILS:associated?'1':'0',
  REFRESH_TOKEN_SECRET:randomUUID(),OMNILIST_READING_BATCH_PROVIDERS:snapshot?'KITSU,MANGAUPDATES,MANGABAKA':'KITSU,MANGAUPDATES',OMNILIST_GAME_ENROLLMENT_PROVIDERS:''});
let browser,control,panel,replica,api,egress=false,origin,stopReason,started,jobId,progress={};
const sockets=new Set(), stages=new Map(), traces=new AsyncLocalStorage();
const times={}, routes={}, providers={}, latest=new Map();
const elapsed=()=>Date.now()-started;
const mark=key=>{if(started) times[key]??=elapsed();};
const halted=()=>stopReason||existsSync(join(dir,'stop'));
function halt(reason) {
  stopReason??=reason;
  egress=false;
  for (const socket of sockets) socket.destroy();
}
const proxy=createServer((req,res)=>res.writeHead(403).end());
proxy.on('connection',s=>{sockets.add(s);s.once('close',()=>sockets.delete(s));s.on('error',()=>s.destroy());});
proxy.on('connect',(req,client,head)=>{
  if (!live||!egress||halted()||req.url!=='mangak.io:443') return client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  const remote=connect(443,'mangak.io');
  client.on('close',()=>remote.destroy());
  remote.on('error',()=>client.destroy());
  remote.on('close',()=>client.destroy());
  remote.once('connect',()=>{
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if(head.length) remote.write(head);
    client.pipe(remote).pipe(client);
  });
});
const actualFetch=globalThis.fetch;
globalThis.fetch=async (url,options={})=>{
  const u=new URL(url);
  if (u.protocol==='http:'&&u.hostname==='127.0.0.1') return actualFetch(url,{...options,redirect:'error'});
  const context=traces.getStore();
  const detail=associated&&/^[1-9]\d{0,17}$/u.test(context?.recordId)&&options.method==='GET'&&
    u.href==='https://api.mangaupdates.com/v1/series/'+context.recordId;
  const name=u.origin+u.pathname==='https://kitsu.io/api/edge/manga'?'KITSU':
    detail||u.origin+u.pathname==='https://api.mangaupdates.com/v1/series/search'?'MANGAUPDATES':null;
  if(!live||!name||!context||halted()||options.redirect!=='error'||options.credentials!=='omit'){
    halt('unexpected outbound request');throw Error('Outbound policy');
  }
  const term=detail?undefined:name==='KITSU'?u.searchParams.get('filter[text]'):JSON.parse(options.body).search;
  if(term!==context.term||/https?:\/\/|mangak\.io|mangabuddy\.com/i.test(term)) {
    halt('unexpected connector input');throw Error('Unsafe lookup');
  }
  const p=providers[name]??={requests:0,errors:0,status:{},streak:0,ms:0};
  const now=Date.now();
  if(p.active||now-p.last<(name==='KITSU'?2000:3000)-5) {
    halt('provider concurrency or cadence');throw Error('Provider limit');
  }
  p.last=now;p.active=true;p.requests++;context.sent=true;
  try {
    const response=await actualFetch(url,options);
    context.http=response.status;
    p.status[response.status]=(p.status[response.status]??0)+1;
    if([401,403,429].includes(response.status)) halt(name+' HTTP '+response.status);
    if(response.ok) p.streak=0;
    else if(++p.streak>=3) halt(name+' repeated HTTP errors');
    return response;
  } catch(error) {
    p.errors++;
    if(++p.streak>=3) halt(name+' repeated network errors');
    throw error;
  } finally {p.active=false;p.ms+=Date.now()-now;}
};
const express=require('express'), mongoose=require('mongoose');
const {MongoMemoryReplSet}=require('mongodb-memory-server-core');
const until=async(fn,label,timeout=25000)=>{
  const end=Date.now()+timeout;
  while(Date.now()<end&&!halted()){
    try{const value=await fn();if(value) return value;}catch{}
    await sleep(150);
  }
  throw Error(stopReason|| (halted()?'explicit stop':label));
};
const ev=(fn,arg)=>panel.evaluate('('+fn.toString()+')('+JSON.stringify(arg??null)+')');
const click=selector=>ev(sel=>{
  const b=document.querySelector(sel);
  if(!b?.getClientRects().length||b.disabled) throw Error('Missing control '+sel);
  b.click();
},selector);
async function prepare(session) {
  proxy.listen(0,'127.0.0.1');await once(proxy,'listening');
  browser=spawn(executable,['--headless=new','--user-data-dir='+profile,'--remote-debugging-port=0','--load-extension='+extension,
    '--disable-background-networking','--no-first-run','--disable-component-update','--disable-sync','--disable-quic',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--proxy-server=http://127.0.0.1:'+proxy.address().port,
    'about:blank'],{windowsHide:true,stdio:'ignore'});
  const debug=await until(async()=> 'http://127.0.0.1:'+(await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'profile');
  const list=async()=>await (await fetch(debug+'/json/list')).json();
  control=await connectTarget((await (await fetch(debug+'/json/version')).json()).webSocketDebuggerUrl);
  await control.send('Browser.setDownloadBehavior',{behavior:'deny'});
  const worker=await until(async()=>(await list()).find(t=>t.type==='service_worker'&&t.url.endsWith('/worker.js')),'service worker');
  const page=await until(async()=>(await list()).find(t=>t.url==='about:blank'),'blank panel target');
  panel=await connectTarget(page.webSocketDebuggerUrl);
  await panel.send('Page.navigate',{url:new URL('panel.html',worker.url).href});
  await until(()=>ev(()=>!!document.querySelector('#recordCount')),'panel');
  await ev(account=>chrome.storage.session.set({account}),session);
  await panel.send('Page.reload');
  await until(()=>ev(()=>/titles?/.test(document.querySelector('#recordCount')?.textContent)),'loaded panel');
  await click('nav [data-view=settings]');
  await until(()=>ev(()=>document.querySelector('#accountStatus')?.textContent.includes('Connected as')),'disposable account');
  await click('#readingBatchProviders');
  assert.ok(await ev(()=>document.querySelector('#readingBatchProviders').checked));
  const start=Date.now();
  for(let i=0;i<urls.length;i+=8){
    const group=urls.slice(i,i+8);
    // A discard can replace the tab id and return a transient tab snapshot.
    // Create each URL once, then check the actual discarded set by exact URL.
    await ev(values=>Promise.all(values.map(url=>chrome.tabs.create({active:false,url}))).then(()=>true),group);
    await until(()=>ev(async values=>{
      const tabs=(await chrome.tabs.query({})).filter(t=>values.includes(t.url));
      if(tabs.length!==values.length||tabs.some(t=>t.pendingUrl||(!t.discarded&&t.status!=='complete')))return false;
      if(tabs.every(t=>t.discarded)) return true;
      await Promise.all(tabs.filter(t=>!t.discarded).map(t=>chrome.tabs.discard(t.id)));
      const discarded=await chrome.tabs.query({discarded:true});
      return values.every(url=>discarded.some(t=>t.url===url&&!t.pendingUrl));
    },group),'dormant group '+i);
    if(i%80===0) await writeProgress({preparing:i+group.length,elapsedMs:Date.now()-start,readerEgress:false});
  }
  assert.ok(await ev(async targets=>{
    const all=await chrome.tabs.query({discarded:true});
    const sorted=all.map(t=>t.url).sort();
    if(JSON.stringify(sorted)!==JSON.stringify(targets.sort())) return false;
    const track=new Set(all.map(t=>t.id));
    window.woken=0;
    chrome.tabs.onUpdated.addListener((id,delta)=>{if(track.has(id)&&delta.discarded===false)window.woken++;});
    return true;
  },urls),'exact dormant inputs');
  // Even an unexpected restore must not load any of the discarded reader documents.
  await ev(async()=>chrome.declarativeNetRequest.updateSessionRules({addRules:[{
    id:1,action:{type:'block'},condition:{requestDomains:['mangak.io','mangabuddy.com'],excludedTabIds:[-1]}
  }]}));
  times.prepare=Date.now()-start;
}

function traceWebsite() {
  const connector=require('./providers/readingCatalog');
  if(snapshot){
    const index=require('./providers/readingSnapshot');
    const local=index.lookup;
    index.lookup=term=>{
      const {sourceKey,title}=traces.getStore();
      const response=local(term);
      const {sameTitle,serialComic}=require('./utils/readingTitle');
      appendFileSync(join(dir,'queries.private.jsonl'),JSON.stringify({sourceKey,term,primary:title===term,
        provider:'MANGABAKA',offline:true,state:response.state,candidates:response.candidates.map(c=>({
          id:c.externalId,title:c.title,kind:c.kind,serial:serialComic(c),exact:sameTitle(c,term)}))})+'\n');
      return response;
    };
  }
  const lookup=connector.lookupReadingProviders;
  const readRecord=connector.readReadingProviderRecord;
  const catalog=require('./services/readingBatchCatalog');
  const decide=catalog.decide;
  const {serialComic,sameTitle}=require('./utils/readingTitle');
  // Observe actual inputs/outputs. Never replace a connector response or modify its terms.
  catalog.decide=async(...args)=>{
    const {sourceKey,title}=args[1];
    return traces.run({sourceKey,title},()=>decide(...args));
  };
  if(associated) connector.readReadingProviderRecord=async input=>{
    const {sourceKey,title}=traces.getStore();
    const request={recordId:input.externalId},start=Date.now();
    const response=await traces.run(request,()=>readRecord(input));
    if(response.state!=='cooldown'){
      const c=response.candidate;
      const record={sourceKey,provider:input.provider,state:response.state,...request,ms:Date.now()-start,
        candidates:c?[{id:c.externalId,title:c.title,kind:c.kind,format:c.format,credits:c.creators?.length,
          serial:serialComic(c),exact:sameTitle(c,title)}]:[]};
      appendFileSync(join(dir,'queries.private.jsonl'),JSON.stringify(record)+'\n');
    }
    return response;
  };
  connector.lookupReadingProviders=async(...args)=>{
    const {sourceKey,title}=traces.getStore();
    const {title:term,providers:[provider]}=args[0];
    const request={term};
    const start=Date.now();
    const response=await traces.run(request,()=>lookup(...args));
    const state=response.providers[0].state;
    if(state!=='cooldown'){
      const record={sourceKey,provider,primary:title===term,state,...request,ms:Date.now()-start,
        candidates:response.candidates.map(c=>({id:c.externalId,title:c.title,kind:c.kind,
          format:c.format,credits:c.creators?.length,serial:serialComic(c),exact:sameTitle(c,term)}))};
      appendFileSync(join(dir,'queries.private.jsonl'),JSON.stringify(record)+'\n');
    }
    return response;
  };
}

function observe(req,res,next){
  const path=req.path, start=Date.now();
  const type=path.endsWith('/reading-batches')?'stage':path.endsWith('/process')?'process':
    path.includes('/reading-inventory/')?'owner':path.endsWith('/link/token')?'rotate':null;
  if(type){
    const reply=res.json.bind(res);
    res.json=body=>{
      const stat=routes[type]??={requests:0,ms:0,status:{}};
      stat.requests++;stat.ms+=Date.now()-start;
      const code=res.statusCode;
      stat.status[code]=(stat.status[code]??0)+1;
      if(code>=400) halt(type+' HTTP '+code+' '+(body?.code??''));
      if(type==='stage'&&code===202){
        if(!req.body?.allowProviders||req.body.savedWorkRevision!==1) halt('unexpected batch configuration');
        mark('firstStage');
        const id=body.batchId;
        stages.set(id,body.total);
        times.lastStage=elapsed();
        appendFileSync(join(dir,'stage.jsonl'),JSON.stringify({id,elapsed:elapsed(),total:body.total})+'\n');
      }
      if(type==='process'){
        mark('firstProcess');
        if(body.outcomes?.some(o=>o.saved)) mark('firstSave');
        if(body.outcomes?.some(o=>o.saved&&o.saved.tracking.visibility!=='private')) halt('owner visibility');
        if(body.outcomes?.some(o=>['review','tentative','linked'].includes(o.state))) mark('firstTerminal');
        times.lastProcess=elapsed();
      }
      if(type==='owner'&&body.binding) mark('firstOwnerInventory');
      if(body?.counts) latest.set(body.batchId,body.counts);
      return reply(body);
    };
  }
  next();
}

async function readCheckpoint() {
  return ev(async id=>{
    const {get,all}=await import('./core/db.js');
    const j=id?await get('settings',id):(await all('settings')).find(t=>t.incremental&&t.archiveId);
    if(!j) return;
    const parts=[j,...j.completedParts??[],...j.deferredParts??[]];
    return {id:j.id,roots:j.scan?.cursor??j.scan?.total,total:j.scan?.total,attempts:j.scan?.attempts??j.migration?.requests,
      verified:parts.reduce((n,p)=>n+Object.values(p.expected??{}).filter(item=>item.proof).length,0),
      terminal:parts.reduce((n,p)=>n+Object.values(p.expected??{}).filter(item=>item.proof&&
        ['review','tentative','linked'].includes(item.result?.state)).length,0),
      measurements:j.scan?.measurements??j.migration?.measurements,
      redirects:j.scan?.titleRedirects??j.migration?.titleRedirects,readerStates:Object.values(j.scan?.checked??{}).reduce((a,r)=>{
        a[r.status]=(a[r.status]??0)+1;return a;
      },{}),failed:j.error,paused:j.paused,finished:j.finished,
      stop:j.scan?.stopReason??j.migration?.stopReason,saved:j.saved,pendingParts:j.deferredParts?.length??0,
      migration:j.migration,woken:window.woken};
  },jobId);
}
async function monitor() {
  let lastActivity=0,lastMarker,first=false,lastUpdate=0;
  const delays=[];
  for(;;){
    if(halted()) throw Error(stopReason||'explicit stop');
    const t=Date.now();
    const state=await readCheckpoint();
    if(!state){
      if(elapsed()>35000) throw Error('no durable scan job');
      await sleep(500);continue;
    }
    const {id,failed,...row}=state;
    jobId=id;
    const ping=Date.now();
    await ev(()=>document.querySelector('#manifestStatus')?.textContent.length);
    delays.push(Date.now()-ping);
    const roots=row.roots??(row.migration?observations.initialRoots:0);
    if(state.verified) mark('firstVerified');
    if(state.terminal) mark('firstVerifiedTerminal');
    if(state.migration) times.capture=state.migration.elapsedMs;
    const server={};
    for(const counts of latest.values()) for(const [name,n] of Object.entries(counts)) server[name]=(server[name]??0)+n;
    const batchRows=[...stages.values()].reduce((a,b)=>a+b,0);
    const activity=JSON.stringify([roots,batchRows,server,state.verified,...Object.values(providers).map(p=>p.requests)]);
    if(activity!==lastMarker){lastActivity=elapsed();lastMarker=activity;}
    const lag=[...delays].sort((a,b)=>a-b);
    progress={...row,roots,wallMs:elapsed(),times,providers,server,routes,stages:stages.size,batchRows,
      checkpointReadMs:ping-t,panelP95:lag[Math.floor(.95*lag.length)],panelMax:lag.at(-1)};
    await writeProgress(progress);
    if(!first&&state.verified&&stages.size){
      first=true;await save('first.json',progress);
      console.log('First owner verification',elapsed(),roots,stages.size);
    }
    if(elapsed()-lastUpdate>=60000){lastUpdate=elapsed();console.log('Checkpoint',roots,stages.size,state.verified,server);}
    if(failed||state.paused||state.stop||state.woken||state.finished||state.measurements?.throttleRetries){
      throw Error(failed||state.stop||'unexpected pause, wake, throttling or incomplete termination');
    }
    if((roots>=12&&!stages.size)||(roots>=24&&!first)||(elapsed()>150000&&!times.firstVerifiedTerminal)||
      elapsed()-lastActivity>180000||elapsed()>12*3600000) throw Error('stage, match or readback stalled');
    if(state.saved){
      times.wall=elapsed();
      return;
    }
    await sleep(first?4500:500);
  }
}

async function seal(models,final) {
  const {Batch,Item,Entity,ReadingObservation,ReadingRecovery}=models;
  const docs=await Batch.find({}).select('rows.capture rows.outcome rows.attempts').lean();
  const rows=docs.flatMap(b=>b.rows.map(({capture:c,outcome:o,attempts})=>({
    batchId:String(b._id),sourceKey:c.sourceKey,title:c.title,aliases:c.aliases,creators:c.creators,medium:c.medium,
    synopsisPresent:!!c.synopsis,observations:c.source.observations?.length,attempts,state:o?.state??'queued',reason:o?.reason,
    resolution:o?.resolution,workState:o?.saved?.workState,choicesComplete:o?.choicesComplete,
    choices:o?.choices?.map(choice=>({title:choice.evidence?.title,medium:choice.evidence?.kind})),
    mediaId:o?.mediaId,trackingId:o?.trackingId,providerRefs:o?.saved?.providerRefs?.map(r=>[r.provider,r.externalId])
  })));
  const db={batches:docs.length,sources:await ReadingRecovery.countDocuments(),tracking:await Item.countDocuments(),
    observations:await ReadingObservation.countDocuments(),pages:await Entity.countDocuments(),
    publicTracking:await Item.countDocuments({companionPrivate:{$ne:true}}),
    identified:await Entity.countDocuments({workState:'identified'}),review:await Entity.countDocuments({workState:'details-under-review'})};
  const queryBytes=await readFile(join(dir,'queries.private.jsonl')).catch(()=>Buffer.alloc(0));
  const data={final,versions,db,progress,queriesSHA256:sha(queryBytes),rows};
  await save('sealed.private.json',data);
  const pin=sha(await readFile(join(dir,'sealed.private.json')));
  await save('seal.json',{pin,final,db});
  if(!final) return;
  const receipt=await ev(async()=>{
    const {message,currentOwnerKey}=await import('./ui.js');
    return message('manifest-receipt',{owner:await currentOwnerKey()});
  });
  await save('readback.private.json',receipt);
  const checks=receipt.summary;
  const sourceRows=new Map(receipt.rows.map(r=>[r.batchId+'|'+r.sourceKey,r]));
  const verified=rows.every(r=>{
    const proof=sourceRows.get(r.batchId+'|'+r.sourceKey);
    return proof?.verified&&proof.catalog===r.state&&proof.mediaId===r.mediaId&&proof.trackingId===r.trackingId;
  });
  const allDormant=await ev(async()=> (await chrome.tabs.query({discarded:true})).length);
  const report=classify(rows,queryBytes.toString('utf8').split('\n').filter(Boolean).map(s=>JSON.parse(s)));
  await save('diagnosis.private.json',report.details);
  const complete=!!(verified&&!db.publicTracking&&checks.archived===urls.length&&!checks.unaccounted&&!checks.missingRowEvidence&&
    checks.verifiedRows===rows.length&&checks.verifiedOccurrences===urls.length&&db.batches===stages.size&&
    db.sources===checks.sources&&checks.observations===db.observations&&db.observations===checks.verifiedObservations&&
    allDormant===urls.length);
  await save('result.json',{pin,complete,observations,db,checks,verified,allDormant,times,
    capture:progress.migration,providers,routes,coverage:report.counts,causes:report.causes});
  console.log('Owner verification',complete,checks,report.counts);
  if(!complete) process.exitCode=1;
}


let models, snapshotStarted=false;
try{
  replica=await MongoMemoryReplSet.create({replSet:{count:1}});
  assert.match(replica.getUri(),/^mongodb:\/\/127\.0\.0\.1:/);
  await mongoose.connect(replica.getUri());
  traceWebsite();
  const app=express();
  app.use(observe);
  app.use(require('./index.js'));
  api=app.listen(0,'127.0.0.1');
  await once(api,'listening');
  origin=process.env.OMNILIST_SITE_ORIGIN='http://127.0.0.1:'+api.address().port;
  const ready=require('./services/companionReadiness');
  await ready.initialize(mongoose.connection);
  const caps=await (await fetch(origin+'/api/companion/v1/capabilities')).json();
  assert.ok(ready.available()&&caps.savedWork.readingBatch&&caps.savedWork.readingProgress.revision===1);
  const {ReadingObservation,ReadingRecovery}=require('./models/companion');
  models={ReadingRecovery,ReadingObservation,Batch:require('./models/readingBatch'),Item:require('./models/mediaListItem'),
    Entity:require('./models/catalogEntity')};
  const User=require('./models/user/user');
  const initial={};
  for(const [k,v] of Object.entries({User,...models})){
    initial[k]=await v.countDocuments();
    assert.equal(initial[k],0);
  }
  const owner=await User.create({email:'field@example.test',password:await require('bcrypt').hash(randomUUID(),4),
    userName:'Field Fixture',status:'OK'});
  const refreshToken=randomBytes(32).toString('base64url');
  const device=await require('./models/companionDevice').create({owner:owner._id,clientId:'omnilist-browser',
    state:'active',sessionVersion:0,refreshHash:sha(refreshToken),expiresAt:new Date(Date.now()+13*3600000)});
  // Force the normal rotating, scoped device refresh before the first upload.
  const session={origin,auth:'device',userId:owner.id,name:'Field Fixture',refreshToken,
    token:require('./security/authenticateUser').generateAccessToken(owner,{deviceSessionId:device.id}),expiresAt:Date.now()};
  const manifestPath=join(extension,'manifest.json');
  const manifest=await read(manifestPath);
  manifest.host_permissions=[origin+'/*','https://mangak.io/*'];
  manifest.permissions.push('webRequest','declarativeNetRequest');
  manifest.optional_permissions=manifest.optional_permissions.filter(x=>x!=='webRequest');
  await writeFile(manifestPath,JSON.stringify(manifest));
  await writeFile(join(extension,'core/website.js'),'export const WEBSITE_ORIGIN='+JSON.stringify(origin)+';');
  await writeFile(join(extension,'reader-pacing.json'),JSON.stringify(pacing));
  await save('plan.json',{live,associated,snapshotSHA256:snapshot?process.env.OMNILIST_MANGABAKA_SHA256:undefined,versions,initial,origin,inputSHA:sha(frozen),observations,pacing,
    connectors:{KITSU:2000,MANGAUPDATES:3000},pid:process.pid});
  console.log('Empty stores',initial,observations);
  await prepare(session);
  await save('dormant.json',{...observations,times,readerEgress:false});
  console.log('Dormant inventory verified',times);
  if(live){
    started=Date.now();
    egress=true;
    await click('#scanSyncManifest');
    await monitor();
    egress=false;
    snapshotStarted=true;
    await seal(models,true);
  }
}catch(error){
  halt(stopReason||'incomplete');
  const problem={stage:stopReason,elapsed:started?elapsed():0,progress};
  await save('stopped.json',problem);
  await save('error.private.json',{message:error.message,stack:error.stack});
  if(started&&models&&!snapshotStarted) await seal(models,false).catch(()=>{});
  console.error('Stopped. See private diagnostic in run directory.');
  process.exitCode=1;
}finally{
  halt('closed');
  panel?.close();
  if(control) {
    await Promise.race([control.send('Browser.close').catch(()=>{}),sleep(1200)]);
    control.close();
  }
  if(browser?.exitCode===null){
    await Promise.race([once(browser,'exit'),sleep(5500)]);
    if(browser.exitCode===null) browser.kill();
  }
  if(proxy.listening) proxy.close();
  if(api){api.closeAllConnections();api.close();}
  await mongoose.disconnect();
  await replica?.stop();
  process.chdir(browserRoot);
  await rm(work,{recursive:true,force:true,maxRetries:5,retryDelay:300});
}
