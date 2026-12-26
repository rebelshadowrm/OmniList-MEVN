// Diagnostic only. Real local Website and MongoDB, recorded normalized early searches,
// real offline third catalog. No live readers or connectors and no production credentials.
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import {resolve,join} from 'node:path';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {verify} from './review-field.mjs';

const [dir,output]=process.argv.slice(2);
const {summary,reviews}=await verify(dir);
assert.ok(summary.complete);
const misses=reviews.filter(r=>r.disposition==='incomplete');
assert.ok(misses.length && misses.length<=50);
const target=resolve(output);
const require=createRequire(resolve(process.env.MEVN_ROOT,'server/index.js'));
const providerOrder='KITSU,MANGAUPDATES';
for(const k of ['MONGODB_URI','OMNILIST_ENV','OMNILIST_READING_BATCH_ANILIST_AUTHORIZED','OMNILIST_SITE_ORIGIN'])delete process.env[k];
Object.assign(process.env,{NODE_ENV:'test',OMNILIST_GAME_ENROLLMENT_PROVIDERS:'',MONGOMS_RUNTIME_DOWNLOAD:'false',
  OMNILIST_READING_BATCH_MANGAUPDATES_DETAILS:'0',OMNILIST_READING_BATCH_PROVIDERS:providerOrder,
  ACCESS_TOKEN_SECRET:randomUUID(),REFRESH_TOKEN_SECRET:randomUUID()});
const local=fetch;
globalThis.fetch=async (input,opts)=>{
  assert.equal(new URL(input).origin,origin);
  return local(input,{...opts,redirect:'error'});
};
const express=require('express'), mongoose=require('mongoose');
const {MongoMemoryReplSet}=require('mongodb-memory-server-core');
const root=process.cwd(), work=await mkdtemp(join(tmpdir(),'reading-cascade-'));
process.chdir(work);
let replica, api, origin;
const result={baselinePin:summary.pin,mode:'Recorded normalized query summaries, original titles and positions, synthetic private links and local public snapshot',
  live:false,detailRequests:false,snapshot:process.env.OMNILIST_MANGABAKA_SHA256,inputs:misses.length};
const traces=new Map();
const captures=misses.map((r,i)=>{
  for(const q of r.queries) traces.set(q.provider+'|'+q.term,q);
  const series='sample-'+i, resumeChapter=r.chapter??null;
  const resumeUrl='https://mangak.io/'+series+(resumeChapter?'/'+resumeChapter:'')+'?position=fixture#reader';
  const observedAt='2026-12-01T00:00:00.000Z';
  return {title:r.title,aliases:r.aliases.filter(a=>!/^(none|manhwa|manga|manhua|webcomic)$/i.test(a)),medium:r.medium,
    creators:r.creators,status:r.status,sourceKey:createHash('sha256').update(series).digest('hex'),
    source:{series,resumeUrl,observations:[{resumeChapter,resumeUrl,observedAt}]},progress:{resumeChapter,observedAt}};
});
const counts={};
try {
  replica=await MongoMemoryReplSet.create({replSet:{count:1,ip:'127.0.0.1'}});
  assert.match(replica.getUri(),/^mongodb:\/\/127\.0\.0\.1:/);
  await mongoose.connect(replica.getUri());
  const connector=require('./providers/readingCatalog');
  const snapshot=require('./providers/readingSnapshot');
  const realLookup=snapshot.lookup;
  snapshot.lookup=term=>{
    counts.MANGABAKA=(counts.MANGABAKA??0)+1;
    return realLookup(term);
  };
  connector.lookupReadingProviders=async ({title,providers:[provider]})=>{
    const trace=traces.get(provider+'|'+title);
    if(!trace)throw Error('Missing prior provider response');
    counts[provider]=(counts[provider]??0)+1;
    const {state}=trace;
    // The old trace did not preserve the full raw bytes or creator names.
    return {state,candidates:trace.candidates.map(c=>({...c,provider,externalId:c.id,
      attribution:{url:provider==='KITSU'?'https://kitsu.io/manga/'+c.id:'https://api.mangaupdates.com/v1/series/'+c.id}})),
      providers:[{state,provider}]};
  };
  const app=express();
  app.use(require('./index.js'));
  api=app.listen(0,'127.0.0.1');await once(api,'listening');
  origin=process.env.OMNILIST_SITE_ORIGIN='http://127.0.0.1:'+api.address().port;
  const ready=require('./services/companionReadiness');
  await ready.initialize(mongoose.connection);
  assert.ok(ready.available());
  const User=require('./models/user/user'),Device=require('./models/companionDevice');
  const Entity=require('./models/catalogEntity'),Item=require('./models/mediaListItem');
  const {ReadingObservation,ReadingRecovery}=require('./models/companion');
  assert.equal(await Entity.countDocuments(),0);
  const owner=await User.create({email:'cascade@example.test',password:await require('bcrypt').hash(randomUUID(),4),
    userName:'Cascade Fixture',status:'OK'});
  const device=await Device.create({owner:owner._id,clientId:'omnilist-browser',state:'active',sessionVersion:0,expiresAt:new Date(Date.now()+300000)});
  const auth=require('./security/authenticateUser').generateAccessToken(owner,{deviceSessionId:device.id});
  const call=async (path,body,key=randomUUID())=>{
    const resp=await fetch(origin+'/api/companion/v1/'+path,{method:body?'POST':'GET',
      headers:{Authorization:'Bearer '+auth,'Content-Type':'application/json','Idempotency-Key':key},
      body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(25000)});
    const data=await resp.json();
    if(!resp.ok)throw Error('Local API '+resp.status+' '+data.code);
    return data;
  };
  async function send(){
    const body={savedWorkRevision:1,allowProviders:true,captures};
    const key=randomUUID();
    let batch=await call('reading-batches',body,key);
    for(let n=0;batch.remaining&&n<captures.length;n++)batch=await call('reading-batches/'+batch.batchId+'/process',{});
    assert.equal(batch.remaining,0);
    assert.equal(batch.outcomes.length,captures.length);
    const again=await call('reading-batches',body,key);
    assert.equal(again.batchId,batch.batchId);
    assert.deepEqual(again.outcomes,batch.outcomes);
    return new Map(batch.outcomes.map(o=>[o.sourceKey,o]));
  }
  const prior=await send();
  result.before=Object.fromEntries(Object.entries(Object.groupBy([...prior.values()],o=>o.state)).map(([k,a])=>[k,a.length]));
  assert.ok([...prior.values()].every(o=>o.state==='tentative'&&o.resolution==='incomplete'));
  process.env.OMNILIST_READING_BATCH_PROVIDERS=providerOrder+',MANGABAKA';
  const final=await send();
  const rows=[];
  for(const c of captures){
    const a=prior.get(c.sourceKey),b=final.get(c.sourceKey);
    const {binding,rows:inventory}=await call('reading-inventory/'+b.trackingId+'?savedWorkRevision=1');
    assert.equal(binding.trackingId,a.trackingId);
    assert.equal(binding.mediaId,b.mediaId);
    assert.equal(binding.tracking.visibility,'private');
    assert.equal(binding.tracking.resumeChapter,c.progress.resumeChapter);
    assert.equal(binding.tracking.completedChapter,null);
    assert.equal(binding.tracking.status,c.status);
    assert.equal(inventory.find(row=>row.sourceKey===c.sourceKey).resumeUrl,c.source.resumeUrl);
    if(b.state==='linked') assert.ok(binding.providerRefs.some(ref=>ref.provider==='MANGABAKA'));
    rows.push({title:c.title,state:b.state,reason:b.reason,existingPage:a.mediaId===b.mediaId,
      identifiedBy:binding.providerRefs.map(ref=>[ref.provider,ref.externalId])});
  }
  result.after=Object.fromEntries(Object.entries(Object.groupBy(rows,o=>o.state)).map(([k,a])=>[k,a.length]));
  Object.assign(result,{calls:counts,verifiedOwners:rows.length,existingPages:rows.filter(r=>r.existingPage).length,
    pages:await Entity.countDocuments(),tracking:await Item.countDocuments(),recoveries:await ReadingRecovery.countDocuments(),
    observations:await ReadingObservation.countDocuments(),withPosition:captures.filter(c=>c.progress.resumeChapter).length,
    exactReplay:true,privateStatePreserved:true});
  console.log(result);
  assert.equal(result.existingPages,captures.length);
  for(const key of ['pages','tracking','recoveries','observations'])assert.equal(result[key],captures.length);
  await writeFile(join(target,'cascade.private.json'),JSON.stringify(rows,null,2),{flag:'wx'});
  await writeFile(join(target,'cascade.json'),JSON.stringify(result,null,2),{flag:'wx'});
}finally{
  require('./providers/readingSnapshot').close();
  if(api){api.closeAllConnections();api.close()}
  await mongoose.disconnect();await replica?.stop();
  process.chdir(root);await rm(work,{recursive:true,force:true,maxRetries:3});
}
