import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {compare,verify,reviewNotes} from './review-field.mjs';
const sha=value=>createHash('sha256').update(value).digest('hex');

test('review can only read final sealed data and never promotes snapshot leads',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'omni-review-'));
  t.after(()=>rm(dir,{force:true,recursive:true}));
  const put=(name,obj)=>writeFile(join(dir,name),typeof obj==='string'?obj:JSON.stringify(obj));
  const sourceKey='sample',batchId='test',mediaId='story',trackingId='tracking';
  const q=JSON.stringify({sourceKey,provider:'KITSU',term:'Unfinished Song',primary:true,
    candidates:[],state:'unmatched'})+'\n';
  const row={sourceKey,batchId,mediaId,trackingId,title:'Unfinished Song',aliases:['歌の旅'],
    creators:[{name:'Sam Doe'}],state:'tentative',resolution:'no-match'};
  const conflict={...row,sourceKey:'second',state:'review',choicesComplete:true,
    choices:[{title:'Choice One',medium:'MANGA'},{title:'Choice Two',medium:'MANHWA'}]};
  const rows=[row,conflict];
  const data=JSON.stringify({queriesSHA256:sha(q),rows,final:true});
  const pin=sha(data);
  await put('sealed.private.json',data);
  await put('seal.json',{final:false,pin});
  await assert.rejects(verify(dir),/final seal/);
  await put('seal.json',{final:true,pin});
  await put('queries.private.jsonl',q+' ');
  await assert.rejects(verify(dir),/Trace digest/);
  await put('queries.private.jsonl',q);
  await put('result.json',{complete:true,pin});
  await put('readback.private.json',{occurrences:[{verified:true}],rows:rows.map(o=>({...o,catalog:o.state,verified:true}))});
  const report=await verify(dir);
  assert.deepEqual(report.summary.coverage,{noMatch:1,choices2:1});
  await put('catalog-edition-fingerprints.ndjson',JSON.stringify({title:'歌の旅',type:'manhwa',authors:['Sam Doe','Studio\u2028artist'],id:1})+'\n');
  await put('mangaupdates-2026-12-02-public-edition-facts.ndjson',{title:'Unfinished Song',format:'Novel',id:11});
  const out=await compare(report,dir);
  assert.equal(out.sources.MANGABAKA.evidence.withCreator,1);
  assert.equal(out.sources.MANGAUPDATES.counts.none,1);
  const notes=reviewNotes(report,out);
  assert.match(notes,/Unfinished Song/);
  assert.match(notes,/shared credit/);
  assert.doesNotMatch(notes,/Choice One/);
  assert.equal(out.automaticPromotions,0);
  assert.equal(report.reviews[0].disposition,'noMatch');
  await put('sealed.private.json',data+' ');
  await assert.rejects(verify(dir),/Outcome digest/);
});
