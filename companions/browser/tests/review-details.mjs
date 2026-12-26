// Test-only counterfactual on the frozen misses. No network, MongoDB or write path.
// Inputs are observed query candidates, never the retrospective's matched IDs.
import {verify} from './review-field.mjs';
import {readFile,writeFile} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {join,resolve} from 'node:path';
import assert from 'node:assert/strict';

const [folder,projection]=process.argv.slice(2);
const {summary,reviews}=await verify(folder);
assert.ok(summary.complete);
const require=createRequire(resolve(process.env.MEVN_ROOT,'server/index.js'));
globalThis.fetch=async()=>{throw Error('No outbound access in diagnosis')};
const Connector=require('./providers/readingCatalog');
const Resolution=require('./services/readingResolution');
const {detailIds}=require('./services/readingBatchProviders');
const {titleKey,serialComic,sameTitle}=require('./utils/readingTitle');
const cleaned=alias=>!/^(?:none|manhwa|manhua|manga|webcomic)$/iu.test(alias);
const state={pin:summary.pin,mode:'offline projected public records, no writes or requests',results:{},detailsRequested:0};
const wanted=new Set();
const cases=reviews.map(r=>{
  const hits=new Map();
  for(const q of r.queries){
    if(q.provider!=='MANGAUPDATES'||(!q.primary&&!cleaned(q.term))) continue;
    for(const c of q.candidates) {
      if(!c.serial) continue;
      const keys=hits.get(c.id)??[];
      if(!keys.includes(titleKey(q.term))) keys.push(titleKey(q.term));
      hits.set(c.id,keys);
    }
  }
  const ids=r.disposition==='incomplete'?detailIds(hits):[];
  ids.forEach(id=>wanted.add(id));
  return {r,ids};
});
const records=new Map();
const file=join(projection,'mangaupdates-2026-12-02-public-edition-facts.ndjson');
const input=createReadStream(file,{encoding:'utf8'}),hash=createHash('sha256');
let pending='';
function take(line) {
  if(!line.trim()) return;
  const obj=JSON.parse(line);
  if(wanted.has(String(obj.id))) records.set(String(obj.id),obj);
}
for await(const chunk of input){
  hash.update(chunk);
  const lines=(pending+chunk).split('\n');
  pending=lines.pop();
  lines.forEach(take);
}
take(pending);
state.projection=hash.digest('hex');
assert.equal(state.projection,JSON.parse(await readFile(join(folder,'retrospective.json'))).sources.MANGAUPDATES.sha256);
let now=0;
const lookup=Connector.createReadingProviderLookup({clock:()=>now+=4000,fetcher:async url=>{
  const row=records.get(new URL(url).pathname.split('/').at(-1));
  if(!row) return new Response(null,{status:404});
  return Response.json({series_id:row.id,title:row.title,type:row.format,associated:row.aliases.map(title=>({title})),
    authors:row.credits.map(({name,role})=>({name,type:role}))});
}});
const details=[];
for(const {r,ids} of cases){
  const terms={title:r.title,kind:r.medium,aliases:r.aliases.filter(cleaned),creators:r.creators??[],
    rankMetadata:true,includeAllChoices:true};
  const candidates=[];
  let category=r.reason;
  if (r.disposition==='incomplete'){
    for(const id of ids){
      state.detailsRequested++;
      const {candidate}=await lookup.readReadingProviderRecord({provider:'MANGAUPDATES',externalId:id});
      if(candidate&&serialComic(candidate)&&Resolution.termsFor(terms).names.some(t=>sameTitle(candidate,t))&&
        Resolution.connectorIdentity(candidate)) candidates.push(candidate);
    }
    const result=Resolution.compareCatalog(candidates,terms);
    category=ids.length===0?'noBoundedDetailSet':ids.some(id=>!records.has(id))?'snapshotIncomplete':
      result.state==='single'?'possibleLink':result.state==='review'?'possibleChoices':'noCompatibleDetail';
  }else if(r.disposition==='overFour'){
    // Reconstruct only observed positive alias edges. Credits are absent from this trace.
    const rows=new Map();
    for (const q of r.queries) for(const c of q.candidates.filter(c=>c.exact&&c.serial)){
      const k=q.provider+'|'+c.id;
      if(!rows.has(k)) rows.set(k,{title:c.title,kind:c.kind,aliases:[]});
      rows.get(k).aliases.push(q.term);
    }
    const result=Resolution.compareCatalog([...rows.values()],terms);
    if(result.state==='single'){
      candidates.push(result.item);
      category='possibleNarrowingFromAliasEdges';
    }
  }
  state.results[category]=(state.results[category]??0)+1;
  details.push({title:r.title,category,ids,eligible:candidates.map(c=>({id:c.externalId,title:c.title}))});
}
state.distinctIds=wanted.size;
state.loadedIds=records.size;
for(const [name,data] of [['detail-check.private.json',details],['detail-check.json',state]]){
  await writeFile(join(folder,name),JSON.stringify(data,null,2)+'\n',{flag:'wx'});
}
console.log(state);
