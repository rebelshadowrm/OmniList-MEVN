import assert from 'node:assert/strict';
import {digest,validateArchive} from '../extension/core/archive.js';

// Extends the 700-source disposable Vivaldi benchmark. This path never
// invokes removal, accepts account input, or writes a session archive to disk.
export async function measureScale({sample,ev,until,summary,text,click,active,started,result,roots,proxy,
  stages,processes,readbacks,providerCalls,requests,tracks,batches,observations}) {
  const counts=()=>({stages:stages.length,processes:processes.length,readbacks:readbacks.length,
    requests:requests.length,roots:roots.length,hits:proxy.hits.length});
  const sum=rows=>rows.reduce((total,{start,done})=>total+done-start,0);
  const message=(name,props)=>ev(async({name,props})=>{
    const {message,currentOwnerKey}=await import('./ui.js');
    return message(name,{owner:await currentOwnerKey(),...props});
  },{name,props});
  const check=async(start,before,receipt,wallMs)=>{
    const job=await active();
    assert.ok(job.saved&&job.archiveId===receipt.archiveId);
    const s=receipt.summary;
    assert.equal(s.verifiedOccurrences,sample.length);
    assert.equal(s.verifiedRows,sample.length);
    assert.equal(s.verifiedObservations,sample.length);
    assert.equal(s.unaccounted,0);
    assert.equal(await tracks(),sample.length);
    assert.equal(await batches(),stages.length);
    assert.equal(providerCalls.length,0);
    const calls=requests.slice(before.requests);
    const checkpoint=counts();
    const report={
      wallMs,captureUntilWakeMs:calls.find(r=>r.phase==='capabilities').start-start,
      firstVerifiedMs:job.firstVerifiedAt-start,lastVerifiedMs:job.lastVerifiedAt-start,
      firstStageMs:stages[before.stages].done-start,
      sourceCalls:checkpoint.roots-before.roots,cacheHits:job.evidence['cache-reused']??0,
      websiteCalls:calls.length,stages:checkpoint.stages-before.stages,processingCalls:checkpoint.processes-before.processes,
      ownerCalls:checkpoint.readbacks-before.readbacks,uploadMs:sum(stages.slice(before.stages)),
      processingMs:sum(processes.slice(before.processes)),readbackMs:sum(readbacks.slice(before.readbacks)),
      observations:await observations(),summary:s,scan:job.migration,
    };
    assert.ok(report.lastVerifiedMs>=report.firstVerifiedMs&&report.firstVerifiedMs>0&&report.lastVerifiedMs<=wallMs);
    const record=await ev(async id=>(await import('./core/db.js')).get('archives',id),receipt.archiveId);
    assert.ok(record.liveCapture&&!record.verifiedAt);
    const archive=validateArchive(JSON.parse(JSON.stringify(record.archive)));
    assert.equal(await digest(archive),record.checksum);
    const matching=new Set(sample);
    assert.equal(archive.tabs.filter(t=>t.discarded&&matching.has(t.url)).length,sample.length);
    assert.equal(new Set(archive.tabs.filter(t=>matching.has(t.url)).map(t=>t.url)).size,sample.length);
    await ev(async archive=>{await (await import('./core/library.js')).saveArchive(archive,true);},archive);
    const previewStart=Date.now();
    const preview=await message('cleanup-preview',{id:archive.id,scope:{action:'saved-reading'}});
    report.previewMs=Date.now()-previewStart;
    report.previewCalls=requests.length-checkpoint.requests;
    report.previewOwnerCalls=readbacks.length-checkpoint.readbacks;
    report.eligible=preview.tabs.length;
    assert.equal(preview.tabs.length,sample.length);
    assert.ok(preview.tabs.every(t=>!t.pendingMatch&&matching.has(t.url)));
    assert.equal(new Set(preview.tabs.map(t=>t.url)).size,sample.length);
    assert.equal(proxy.hits.length,checkpoint.hits);
    return report;
  };
  const initial=await summary();
  const cold=await check(started,{stages:0,processes:0,readbacks:0,roots:0,
    requests:requests.filter(call=>call.start<started).length},initial,result.wallMs);
  const baseline=counts(),warmAt=Date.now();
  await click('#scanSyncManifest');
  await until(async()=> (await text('#manifestStatus')).includes('Reading save verified')&&
    (await message('manifest-status')).archiveId!==initial.archiveId,'second account readback',600000);
  const fresh=await summary(), warm=await check(warmAt,baseline,fresh,Date.now()-warmAt);
  assert.equal(warm.cacheHits,sample.length);
  assert.equal(warm.sourceCalls,0);
  assert.equal(proxy.hits.length,baseline.hits);
  const frozen=counts(),unchangedAt=Date.now();
  const same=await message('manifest-start',{archiveId:fresh.archiveId,allowProviders:false});
  assert.ok(same.done&&same.reading?.saved&&same.archiveId===fresh.archiveId);
  const final=await summary();
  assert.deepEqual(final.summary,fresh.summary);
  const noChange={wallMs:Date.now()-unchangedAt,verified:final.summary.verifiedOccurrences,
    sourceCalls:roots.length-frozen.roots,websiteCalls:requests.length-frozen.requests,
    addedTracking:(await tracks())-sample.length,addedBatches:(await batches())-frozen.stages,
    addedObservations:(await observations())-warm.observations};
  assert.deepEqual(counts(),frozen);
  assert.equal(noChange.addedTracking+noChange.addedBatches+noChange.addedObservations,0);
  assert.equal(await ev(async()=> (await chrome.tabs.query({discarded:true})).filter(t=>t.url.startsWith('https://mangak.io/')).length),sample.length);
  return {synthetic:true,seededLocalCatalog:true,externalCalls:0,actualClosures:0,handoffs:1,cold,warm,noChange};
}
