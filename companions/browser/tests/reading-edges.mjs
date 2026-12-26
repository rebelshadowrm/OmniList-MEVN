// Targeted diagnostic. No external requests, no real reader URLs, no live sign-in.
import assert from 'node:assert/strict';
import {readFile,writeFile,mkdtemp} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createHash} from 'node:crypto';
import {join,resolve} from 'node:path';
import {verify} from './review-field.mjs';
import {setTimeout as sleep} from 'node:timers/promises';

export async function freezeInputs(artifacts) {
  const dir=resolve(process.env.EDGE_RUN);
  const {summary,reviews}=await verify(dir);
  assert.ok(summary.complete);
  const report=await readFile(resolve(process.env.EDGE_REPORT),'utf8');
  const weak=report.split('Check first')[1].split(/\r?\n\r?\n/).slice(1,10);
  const selected=reviews.filter(r=>r.disposition==='incomplete'&&weak.some(block=>block.startsWith(r.title+'  ')));
  assert.equal(selected.length,weak.length);
  const controls=Array.from({length:12},(_,i)=>({title:'Fixture Tidal Atlas '+(100+i),chapter:'chapter-'+(10+i),
    aliases:[],creators:[],medium:'MANGA',control:i===11?'empty':i===10?'unique':'choice'}));
  const inputs=[...controls,...selected];
  const records={},urls=[],titles={},traces=new Map();
  for (const [i,r] of inputs.entries()) {
    const slug='edge-'+i;
    records[slug]={title:r.title,aliases:r.aliases,creators:r.creators,medium:r.medium,chapter:r.chapter,control:r.control};
    titles[slug]=r.title;
    urls.push('https://'+(i%2?'mangak.io':'mangabuddy.com')+'/'+slug+(r.chapter?'/'+r.chapter+'?panel=2#resume':''));
    for(const query of r.queries??[]) traces.set(query.provider+'|'+query.term,query);
  }
  const directory=await mkdtemp(join(artifacts,'edge-check-'));
  const data=JSON.parse(await readFile(join(dir,'retrospective.json')));
  assert.equal(summary.pin,data.pin);
  console.log('Isolated diagnostic',directory);
  return {directory,records,urls,titles,traces,replies:[],authRequests:0,pin:summary.pin,
    detailsFile:resolve(process.env.EDGE_DETAILS),digest:data.sources.MANGAUPDATES.sha256};
}

export function html(slug,{records}) {
  const {title:name,aliases:altNames,creators,medium}=records[slug];
  const byRole=role=>creators.filter(c=>c.role===role).map(({name})=>({name}));
  return '<script id="__NEXT_DATA__">'+JSON.stringify({query:{slug},props:{pageProps:{initialManga:{
    name,slug,altNames,authors:byRole('author'),artists:byRole('artist'),genres:medium?[{slug:medium.toLowerCase()}]:[]
  }}}})+'</script>';
}

export async function install(provider,log,frozen,require) {
  process.env.OMNILIST_READING_BATCH_PROVIDERS='KITSU,MANGAUPDATES,MANGABAKA';
  process.env.OMNILIST_READING_BATCH_MANGAUPDATES_DETAILS='1';
  const {traces,records,detailsFile,digest}=frozen;
  const wanted=new Set([...traces.values()].filter(q=>q.provider==='MANGAUPDATES').flatMap(q=>q.candidates.map(c=>c.id)));
  const details=new Map(), hash=createHash('sha256');
  let partial='';
  function parse(line) {
    if(!line.trim())return;
    const row=JSON.parse(line);
    if(wanted.has(String(row.id)))details.set(String(row.id),row);
  }
  for await(const bytes of createReadStream(detailsFile,{encoding:'utf8'})){
    hash.update(bytes);
    const lines=(partial+bytes).split('\n');
    partial=lines.pop();
    lines.forEach(parse);
  }
  parse(partial);
  assert.equal(hash.digest('hex'),digest);
  let clock=0;
  const adapter=provider.createReadingProviderLookup({clock:()=>clock+=4000,fetcher:async url=>{
    const id=new URL(url).pathname.split('/').at(-1), row=details.get(id);
    assert.ok(row,'Detail fixture unavailable');
    log.push({provider:'MU detail',id});
    return Response.json({series_id:row.id,title:row.title,type:row.format,associated:row.aliases.map(title=>({title})),
      authors:row.credits.map(({name,role})=>({name,type:role}))});
  }});
  provider.readReadingProviderRecord=adapter.readReadingProviderRecord;
  provider.lookupReadingProviders=async ({title,providers:[provider]})=>{
    const control=Object.values(records).find(r=>r.control&&r.title===title);
    const q=traces.get(provider+'|'+title);
    assert.ok(control||q,'Lookup outside the frozen queries');
    const call={provider,start:Date.now()};
    log.push(call);
    if(!frozen.overlap&&frozen.processing&&frozen.processing===frozen.pending?.id) {
      // Keep a later connector call open while the user reviews an earlier row of this same batch.
      const gate=frozen.overlap={...frozen.pending,start:Date.now()};
      await new Promise(resolve=>{
        const timer=setTimeout(resolve,12000);
        gate.release=()=>{clearTimeout(timer);resolve();};
      });
      gate.done=Date.now();
    }
    await sleep(45);
    call.done=Date.now();
    const candidates=control?Array.from({length:control.control==='empty'?0:control.control==='unique'?1:2},(_,i)=>({
      id:String(Number(control.chapter.slice(8))*10+i+100000),title,kind:'MANGA',
      creators:[{name:i?'South Studio':'North Studio',role:'Artist'}]
    })):q.candidates;
    const state=control?(candidates.length?'candidates':'unmatched'):q.state;
    return {state,candidates:candidates.map(c=>({...c,externalId:c.id,provider,
      attribution:{url:provider==='KITSU'?'https://kitsu.io/manga/'+c.id:'https://api.mangaupdates.com/v1/series/'+c.id}})),
      providers:[{provider,state}]};
  };
}


export async function scan({Entity,Item,Batch,owner,session,launch,origin,ev,until,click,active,summary,
  frozen,proxy,roots,stages,processes,readbacks,providers,stop}) {
  const {urls,records,replies,directory}=frozen;
  const initial=await Promise.all([Entity,Item,Batch].map(model=>model.countDocuments()));
  assert.deepEqual(initial,[0,0,0]);
  await launch(origin,false,session);
  const ids=await ev(async urls=>Promise.all(urls.map(async url=>(await chrome.tabs.create({active:false,url})).id)),urls);
  await until(()=>ev(async ids=>(await Promise.all(ids.map(id=>chrome.tabs.get(id)))).every(t=>t.status==='complete'&&!t.pendingUrl),ids),'test inputs');
  await ev(async ids=>{for(const id of ids) await chrome.tabs.discard(id);},ids);
  const dormant=()=>ev(async urls=>{const tabs=await chrome.tabs.query({discarded:true});return urls.every(u=>tabs.some(t=>t.url===u));},urls);
  await until(dormant,'dormant reader fixtures');
  const hits=proxy.hits.length;
  await click('#readingBatchProviders');
  const start=Date.now();
  await click('#scanSyncManifest');
  await click('nav [data-view=conflicts]');
  const early=await until(async()=>(await summary()).rows.find(r=>r.choiceCount===2),'early conflict',45000);
  const firstChoice=Date.now();
  console.log('First choice at root',roots.length);
  assert.ok(roots.length<urls.length);
  const gate=await until(()=>frozen.overlap,'in-flight provider in same batch',35000);
  try {
    await until(()=>ev(title=>{
      const button=[...document.querySelectorAll('#ingestConflicts button')].find(b=>
        b.closest('section').querySelector('h4')?.textContent.startsWith(title+' | ')&&
        b.closest('div').textContent.includes('South Studio')&&b.getClientRects().length);
      if(!button)return;
      button.click();
      return true;
    },gate.title),'displayed edition selection');
    const response=await until(()=>replies[0],'Website review acknowledgement');
    assert.equal(response.status,200,'review of earlier row while another lookup is running');
    assert.equal(response.trackingId,gate.trackingId);
    await until(async()=>(await summary()).rows.find(r=>r.catalog==='linked'&&r.verified&&
      r.trackingId===gate.trackingId&&r.mediaId===response.mediaId),'linked during scan');
    assert.ok(!gate.done,'provider lookup must still be pending');
  } finally { gate.release(); }
  const title=gate.title,choice=replies[0],saved=gate;
  const selectionReadback=Date.now();
  assert.ok(roots.length<urls.length,'selection verification must precede the last source');
  const selectionRoots=roots.length;
  const nextBatchBeforeFinish=await until(()=>stages.length>1&&roots.length<urls.length,'continued intake');
  await until(async()=>(await active())?.saved,'verified completion',60000);
  const wall=Date.now()-start;
  console.log('Intake done', {wall,firstChoice:firstChoice-start,selected:selectionReadback-start,lastRoot:roots.at(-1).served-start,
    stages:stages.map(r=>r.start-start),processes:processes.map(r=>r.start-start)});
  const result=await summary();
  assert.equal(result.summary.verifiedOccurrences,urls.length);
  assert.equal(result.summary.unaccounted,0);
  assert.ok(await dormant());
  assert.equal(proxy.hits.slice(hits).filter(x=>x.includes('/chapter-')).length,0);
  assert.equal(frozen.authRequests,0);
  assert.equal(roots.length,urls.length);
  assert.equal(new Set(roots.map(r=>r.slug)).size,urls.length);
  await stop();
  await launch(origin,false,session);
  const restored=await summary();
  assert.equal(restored.rows.length,urls.length);
  const api=async suffix=>{
    const r=await fetch(origin+'/api/companion/v1/'+suffix,{headers:{Authorization:'Bearer '+session.token}});
    assert.ok(r.ok);
    return r.json();
  };
  const rows=[];
  for (const row of restored.rows) {
    const {capture,outcome}=await api('reading-batches/'+row.batchId+'/sources/'+row.sourceKey);
    const {binding,rows:inventory}=await api('reading-inventory/'+row.trackingId+'?savedWorkRevision=1');
    const source=inventory.find(s=>s.sourceKey===row.sourceKey);
    const slug=new URL(capture.source.resumeUrl).pathname.split('/')[1];
    const input=records[slug];
    const url=new URL(urls.find(url=>new URL(url).pathname.split('/')[1]===slug));
    url.hostname='mangak.io';
    assert.equal(source.resumeUrl,url.href);
    assert.equal(binding.mediaId,row.mediaId);
    assert.equal(binding.trackingId,row.trackingId);
    assert.equal(outcome.state,row.catalog);
    assert.equal(binding.tracking.completedChapter,null);
    assert.equal(binding.tracking.resumeChapter,input.chapter??null);
    assert.equal(binding.tracking.status,'planning');
    assert.equal(capture.title,input.title);
    assert.ok(row.verified);
    const ref=binding.providerRefs?.[0];
    if(input.title===title){
      assert.equal(row.catalog,'linked');
      assert.ok(ref.externalId.endsWith('1'));
      assert.equal(saved.trackingId,row.trackingId);
    } else if(input.control==='choice')assert.equal(outcome.choices.length,2);
    else if(input.control==='empty')assert.equal(outcome.resolution,'no-match');
    else assert.equal(row.catalog,'linked');
    rows.push({title:input.title,control:input.control,state:outcome.state,provider:ref?.provider,id:ref?.externalId});
  }
  assert.equal(await Item.countDocuments({user:owner._id}),urls.length);
  assert.equal(new Set(restored.rows.map(r=>r.trackingId)).size,urls.length);
  assert.equal(await Batch.countDocuments(),stages.length);
  const edge=rows.filter(r=>!r.control);
  const receipt={mode:'isolated Vivaldi + local Express/Mongo, reconstructed reader fields, recorded search summaries, offline provider details, synthetic control editions and private URLs',
    live:false,pin:frozen.pin,initial,roots:roots.length,weak:edge.length,edgeLinks:Object.fromEntries(Object.entries(Object.groupBy(edge,r=>r.provider)).map(([k,v])=>[k,v.length])),
    detailReads:providers.filter(x=>x.provider==='MU detail').length,
    batches:stages.length,firstChoiceMs:firstChoice-start,review:choice.status,whileSameBatchProcessing:true,autoUpdatedOpenConflicts:true,selectionRoots,selectionReadbackMs:selectionReadback-start,
    anotherBatchBeforeLastRoot:Boolean(nextBatchBeforeFinish),firstStageMs:stages[0].done-start,firstInventoryMs:readbacks[0].done-start,
    lastRootMs:roots.at(-1).served-start,wallMs:wall,verifiedAfterRestart:rows.length,duplicates:0,chapterLoads:0,accountSignIns:0};
  await writeFile(join(directory,'outcomes.private.json'),JSON.stringify(rows,null,2));
  await writeFile(join(directory,'result.json'),JSON.stringify(receipt,null,2));
  console.log(receipt);
}
