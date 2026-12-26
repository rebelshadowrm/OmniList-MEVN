import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtemp,readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const digest=value=>createHash('sha256').update(value).digest('hex');
const browser=fileURLToPath(new URL('..',import.meta.url));
const revision=cwd=>execFileSync('git',['rev-parse','HEAD'],{cwd,encoding:'utf8'}).trim();
const save=async(dir,name,data)=>{
  const bytes=JSON.stringify(data,null,2)+'\n';
  await writeFile(path.join(dir,name),bytes,{flag:'wx'});
  return digest(bytes);
};

export async function freezeInputs(artifacts,root) {
  const directory=await mkdtemp(path.join(artifacts,'blind-'));
  const rows=JSON.parse(await readFile(new URL('fixtures/blind-reader.synthetic.json',import.meta.url)));
  assert.ok(rows.length>0&&rows.length<=12);
  const titles={},aliases={},urls=[];
  for (const [i,[title,alias,chapter]] of rows.entries()) {
    const slug='sample-'+i;
    titles[slug]=title;
    aliases[slug]=alias;
    urls.push('https://'+(i===0?'mangabuddy.com':'mangak.io')+'/'+slug+
      (chapter?'/chapter-'+chapter+'?panel=2#resume':''));
  }
  urls.push(urls[1],'https://mangak.io/unreachable/chapter-3');
  const inputSHA256=await save(directory,'input.json',{format:'synthetic-reading-input-v1',urls,titles,aliases});
  console.log('Frozen synthetic input',path.basename(directory),inputSHA256);
  const hashes={};
  for(const [name,file] of Object.entries({
    browserRunner:new URL('./manifest-website.mjs',import.meta.url),
    capture:new URL(import.meta.url),
    providerFixture:path.join(root,'server/tests/fixtures/blindReadingProviders.cjs'),
    matcher:path.join(root,'server/services/readingResolution.js'),
  })) hashes[name]=digest(await readFile(file));
  return {titles,aliases,urls,directory,inputSHA256,authRequests:0,
    builds:{browser:revision(browser),website:revision(root),hashes}};
}

export function emptyStore(counts) {
  assert.deepEqual(counts,[0,0,0],'A requires an empty catalog, account library and batch store');
}

export function assertReadback(row) {
  assert.ok(row.verified&&row.sameBinding&&row.exactUrl&&row.exactTitle,'Missing source evidence');
  assert.equal(row.chapter,row.expectedChapter,'Saved chapter changed');
  assert.equal(row.completed,null,'Capture inferred completion');
  assert.equal(row.status,'planning');
  if (row.state==='review') {
    assert.ok(row.choicesComplete&&row.choices.length>=2&&row.uniqueChoices,'Incomplete choice set');
    assert.ok(row.choices.every(c=>c.title&&c.kind));
  }
}

async function readRow(ev,row,input) {
  const data=await ev(async({id,batchId,key})=>{
    const {message,currentOwnerKey}=await import('./ui.js');
    const owner=await currentOwnerKey();
    const page=await message('reading-batch-page',{owner,batchId,offset:0});
    const outcome=page.outcomes.find(item=>item.sourceKey===key);
    const inventory=await message('reading-inventory-read',{owner,id});
    const source=inventory.rows.find(item=>item.sourceKey===key);
    const origin=await message('reading-batch-source',{owner,batchId,sourceKey:key});
    return {outcome,source,origin};
  },{id:row.trackingId,batchId:row.batchId,key:row.sourceKey});
  const {outcome,source,origin}=data;
  const choices=outcome.choices??[];
  return {
    title:origin.title,aliases:input.aliases,medium:input.medium,creators:input.creators,
    state:outcome.state,resolution:outcome.resolution,reason:outcome.reason,
    workState:outcome.saved?.workState,verified:row.verified,
    sameBinding:outcome.saved?.mediaId===row.mediaId&&outcome.saved?.trackingId===row.trackingId,
    exactTitle:source?.title===origin.title&&origin.title===input.title,
    exactUrl:source?.resumeUrl===input.url,expectedChapter:input.chapter,
    chapter:row.resumeChapter??null,completed:row.completedChapter??null,status:row.status,
    choicesComplete:outcome.choicesComplete,choices:choices.map(choice=>choice.evidence),
    uniqueChoices:choices.every(c=>c.choiceId)&&new Set(choices.map(c=>c.choiceId)).size===choices.length,
    references:outcome.saved?.providerRefs?.map(({provider,externalId})=>({provider,externalId})),
  };
}

export async function scan({Entity,Item,Batch,owner,session,launch,origin,ev,until,click,active,summary,
  frozen,proxy,roots,stages,processes,readbacks,providers}) {
  const initial=await Promise.all([Entity,Item,Batch].map(model=>model.countDocuments()));
  emptyStore(initial);
  await launch(origin,false,session);
  const {urls,directory,builds,inputSHA256}=frozen;
  const ids=await ev(async urls=>Promise.all(urls.map(async url=>(await chrome.tabs.create({active:false,url})).id)),urls);
  await until(()=>ev(async ids=>(await Promise.all(ids.map(id=>chrome.tabs.get(id))))
    .every(tab=>tab.status==='complete'&&!tab.pendingUrl),ids),'synthetic reader setup');
  await ev(async ids=>{for(const id of ids) await chrome.tabs.discard(id);},ids);
  // Vivaldi may replace tab IDs on discard.
  const discarded=()=>ev(async urls=>{
    const tabs=await chrome.tabs.query({discarded:true});
    return urls.every(url=>tabs.filter(tab=>tab.url===url).length===urls.filter(x=>x===url).length);
  },urls);
  await until(discarded,'all original destinations dormant');
  await click('#readingBatchProviders');
  assert.ok(await ev(()=>document.querySelector('#readingBatchProviders').checked));
  const before=proxy.hits.length, started=Date.now();
  await click('#scanSyncManifest');
  await until(async()=>(await active())?.saved,'cold owner verification',90000);
  const {summary:counts,rows,occurrences}=await summary();
  const wall=Date.now()-started;
  const results=[];
  for (const row of rows) {
    const response=await fetch(origin+'/api/companion/v1/reading-batches/'+row.batchId+'/sources/'+row.sourceKey,
      {headers:{Authorization:'Bearer '+session.token}});
    assert.ok(response.ok);
    const {capture}=await response.json();
    const slug=new URL(capture.source.resumeUrl).pathname.split('/')[1];
    const original=urls.find(url=>new URL(url).pathname.split('/')[1]===slug);
    assert.ok(original&&frozen.titles[slug]);
    const expected=new URL(original);
    expected.hostname='mangak.io';
    const input={...capture,title:frozen.titles[slug],url:expected.href,
      chapter:expected.pathname.split('/')[2]??null};
    const result=await readRow(ev,row,input);
    results.push(result);
  }
  const migration=(await active()).migration;
  const labels={};
  for (const row of results) {
    const key=row.state==='linked'?'linked':row.state==='review'?'conflict':
      row.resolution==='no-match'?'confirmedEmpty':row.reason==='no-compatible-edition'?'incompatible':'incomplete';
    labels[key]=(labels[key]??0)+1;
  }
  const credentialFree=occurrences.map(({state,reason,chapter,row,verified,excluded,shared})=>
    ({state,reason,chapter,row,verified,excluded,shared}));
  const cumulative=series=>series.reduce((n,item)=>n+item.done-item.start,0);
  const raw={format:'omnilist.blind-reading.v1',synthetic:true,liveTraffic:false,initial,builds,inputSHA256,
    counts,labels,rows:results,occurrences:credentialFree,queries:providers,
    providerFailures:providers.filter(p=>p.state==='unavailable').length,
    catalogSeeded:false,authRequests:frozen.authRequests,roots:roots.length,stages:stages.length,
    allDormant:await discarded(),chapterRequests:proxy.hits.slice(before).filter(x=>x.includes('/chapter-')).length,
    tracking:await Item.countDocuments({user:owner._id}),distinctTracking:new Set(rows.map(r=>r.trackingId)).size,
    timingMs:{firstStage:stages[0]?.done-started,capture:migration.elapsedMs,stages:cumulative(stages),
      processing:cumulative(processes),ownerReads:cumulative(readbacks),wall,withIndependentChecks:Date.now()-started}};
  // No diagnostic input, expected identity, or manual selection is loaded before this seal.
  const hash=await save(directory,'baseline.json',raw);
  await writeFile(path.join(directory,'baseline.sha256'),hash+'\n',{flag:'wx'});
  console.log(JSON.stringify({run:path.basename(directory),hash,counts,labels,timingMs:raw.timingMs}));
  assert.equal(raw.authRequests,0);
  assert.equal(raw.chapterRequests,0);
  assert.ok(raw.allDormant);
  assert.equal(raw.distinctTracking,raw.tracking);
  assert.equal(raw.tracking,counts.sources);
  assert.equal(counts.archived-counts.excluded,urls.length);
  assert.equal(counts.unaccounted,0);
  assert.equal(counts.missingRowEvidence,0);
  assert.equal(counts.verifiedObservations,counts.observations);
  assert.equal(counts.verifiedRows,counts.submitted);
  assert.equal(counts.verifiedOccurrences+occurrences.filter(o=>o.reason==='unavailable').length,urls.length);
  assert.equal(await Batch.countDocuments(),stages.length);
  for (const row of results) assertReadback(row);
  // Observe only. Leave decisions untouched.
  const conflicts=results.filter(r=>r.state==='review');
  assert.ok(conflicts.length,'Expected an actionable synthetic conflict');
  await click('#importSummaryButton');
  await until(()=>ev(()=>Boolean(document.querySelector('#importSummary button[data-view=conflicts]'))),'edition action');
  const explanation=await ev(()=>document.querySelector('#importSummary').textContent);
  for(const label of ['Search results were incomplete','No match in the catalogs checked','No compatible comic found']){
    assert.ok(explanation.includes(label),label);
  }
  await click('#importSummary button[data-view=conflicts]');
  const buttons=await until(()=>ev(()=>{
    const labels=[...document.querySelectorAll('#ingestConflicts button')]
      .filter(b=>b.textContent.startsWith('Link ')&&!b.disabled&&b.getClientRects().length);
    return labels.length||false;
  }),'visible edition choices');
  assert.equal(buttons,conflicts.reduce((n,row)=>n+row.choices.length,0));
  await save(directory,'checks.json',{hash,visibleChoices:buttons,verified:results.length});
}
