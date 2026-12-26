import {accountGameHistory,accountGameSourceClaim,enrollAccountGames,readFreshGameTracking,readSavedWorkCapabilities,retryDelay} from './account.js';
import {accountKey,visibleToAccount} from './account-scope.js';
import {digest} from './archive.js';
import {previewBacklog,scopeBacklog} from './backlog.js';
import {get,put,transaction} from './db.js';
import {sourceKey} from './game-source.js';
import {freshInterestEvidence} from './game-interests.js';

const chunkSize=25;
const jobId=account=>'f95-enrollment|'+accountKey(account);
const saveId=(account,key)=>jobId(account)+'|'+key;
const id=value=>typeof value==='string'&&/^[a-f0-9]{24}$/u.test(value);
const publicTitle=({title,externalId})=>{
  const clean=String(title??'').replace(/[\p{Cc}\p{Cf}<>\\]/gu,' ').trim().slice(0,500).trim();
  return /[\p{L}\p{N}]/u.test(clean)&&!/^\//u.test(clean)&&
    !/(?:https?|ftp|file):|www\.|(?:[a-z0-9-]+\.)+[a-z]{2,24}[/#?]|\b(?:token|password|cookie)\s*=/iu.test(clean) ?
    clean : 'F95 thread '+externalId;
};

const publicGameJob=job=>job&&({id:job.id,archiveId:job.archiveId,total:job.total,counts:job.counts,
  done:job.chunks.length===0,paused:job.paused===true,retryAt:job.retryAt,error:job.error});

export async function gameJobStatus(account) {
  return publicGameJob(await get('settings',jobId(account)));
}

export async function beginGameJob(account,archiveId,negotiated) {
  const id=jobId(account);
  const previous=await get('settings',id);
  if (previous?.chunks.length&&previous.archiveId!==archiveId) throw new Error('Finish or resume the pending F95 save first.');
  if (previous?.archiveId===archiveId) {
    if (previous.paused) await put('settings',{...previous,paused:false});
    return gameJobStatus(account);
  }
  const capabilities=negotiated??await readSavedWorkCapabilities(account);
  if (capabilities?.gameEnrollment!==true) {
    throw new Error('This Website has not enabled F95 enrollment.');
  }
  const archived=await get('archives',archiveId);
  if (!archived || !visibleToAccount(archived,accountKey(account)) || await digest(archived.archive)!==archived.checksum) throw new Error('The local capture could not be verified.');
  const config=await get('settings','preferences');
  const games=new Map();
  for (const window of archived.archive.windows) {
    const scoped=scopeBacklog(archived.archive,window.id);
    for (const game of previewBacklog(scoped,{keepOpen:config?.keepOpen}).games) {
      if (game.source==='F95') games.set(game.key,{key:game.key,thread:game.externalId,title:publicTitle(game)});
    }
  }
  if (!games.size) throw new Error('This capture has no eligible F95 threads.');
  const chunks=[], rows=[...games.values()].map((row,index)=>({...row,row:index+1}));
  for (let offset=0;offset<rows.length;offset+=chunkSize) {
    chunks.push({key:crypto.randomUUID(),rows:rows.slice(offset,offset+chunkSize)});
  }
  const job={id,archiveId,visibility:'public',archiveChecksum:archived.checksum,total:rows.length,chunks,
    claimReadback:capabilities.gameSourceClaims?.revision===1,
    counts:{saved:0,existing:0,unresolved:0,failed:0},outcomes:{}};
  await put('settings',job);
  return publicGameJob(job);
}

export async function pauseGameJob(account) {
  const job=await get('settings',jobId(account));
  if (!job?.chunks.length) return publicGameJob(job);
  job.paused=true;
  await put('settings',job);
  return publicGameJob(job);
}

function referenceMatches(media,key) {
  return media.externalRefs?.some(ref=>sourceKey(ref.provider,ref.externalId)===key);
}

export async function advanceGameJob(account) {
  const job=await get('settings',jobId(account));
  const chunk=job?.chunks[0];
  if (!chunk || job.paused || job.retryAt>Date.now()) return publicGameJob(job);
  try {
    if (!chunk.receipts) {
      const rows=chunk.rows.map(({thread,title})=>({baseRevision:0,media:{kind:'GAME',title,allowPublicPlaceholder:true,
        externalRefs:[{provider:'F95',domain:'GAME',externalId:thread}]},patch:{status:'planning',visibility:job.visibility??'private'}}));
      const {results}=await enrollAccountGames(account,rows,chunk.key);
      if (!Array.isArray(results)||results.length!==rows.length||new Set(results.map(result=>result.row)).size!==rows.length) {
        throw new Error('The Website did not return the complete F95 enrollment receipt.');
      }
      chunk.receipts=results;
      await put('settings',job);
    }
    const tracked=new Map((await readFreshGameTracking(account)).map(change=>[change.id,change]));
    const verified=[];
    let missing=0;
    for (const result of chunk.receipts) {
      const row=chunk.rows[result.row];
      const previous=row&&job.outcomes[row.key];
      if (previous && previous.attempt===(chunk.attempt??0)) continue;
      const binding=result.outcome?.saved;
      const tracking=binding&&tracked.get(binding.trackingId);
      if (!row||!['saved','skipped'].includes(result.state)||!id(binding?.mediaId)||!id(binding.trackingId)||
          tracking?.value.media.id!==binding.mediaId||tracking.revision<binding.trackingRevision||
          binding.workState==='identified'&&!referenceMatches(tracking.value.media,row.key)) {
        missing++;
        continue;
      }
      const claim=job.claimReadback&&await accountGameSourceClaim(account,binding.trackingId,row.thread);
      if (job.claimReadback&&!claim) { missing++; continue; }
      const verifiedSource=result.outcome.state==='linked'&&result.outcome.resolution==='identified'&&
        binding.workState==='identified'&&claim==='verified'&&referenceMatches(tracking.value.media,row.key);
      const {mediaId,trackingId,trackingRevision,workState}=binding;
      const {resolution,reason,retryAt}=result.outcome;
      const state=previous?.state==='saved'?'saved':result.state;
      job.outcomes[row.key]={row:row.row,state,mediaId,trackingId,trackingRevision,workState,
        sourceVerified:Boolean(verifiedSource),sourceClaim:claim||undefined,resolution,reason,attempt:chunk.attempt??0};
      if (!previous) job.counts[state==='saved'?'saved':'existing']++;
      if (previous?.resolution!=='identified'&&previous&&resolution==='identified') job.counts.unresolved--;
      else if ((!previous||previous.resolution==='identified')&&resolution!=='identified') job.counts.unresolved++;
      if (state==='saved'&&verifiedSource) verified.push([row.key,job.outcomes[row.key]]);
      const opportunity=resolution==='retryable'&&['rate_limited','provider-budget'].includes(reason);
      if (opportunity && (chunk.attempt??0)<2) {
        job.chunks.push({key:crypto.randomUUID(),rows:[row],attempt:(chunk.attempt??0)+1,
          notBefore:Math.max(Date.now()+3000,Date.parse(retryAt)||0)});
      }
    }
    if (missing) {
      job.error=missing+' saved game bindings await verification.';
      chunk.notBefore=Date.now()+retryDelay({},chunk.failures??0);
      chunk.failures=(chunk.failures??0)+1;
      if (chunk.failures>=6) job.paused=true;
      else if (job.chunks.length>1) job.chunks.push(job.chunks.shift());
      job.retryAt=job.chunks[0].notBefore;
    } else {
      job.chunks.shift();
      delete job.error;
      job.retryAt=job.chunks[0]?.notBefore;
    }
    await transaction(['settings'],'readwrite',async stores=>{
      const table=stores('settings');
      for (const [key,outcome] of verified) await table.put({id:saveId(account,key),...outcome});
      await table.put(job);
    });
    return publicGameJob(job);
  } catch (error) {
    if (!chunk.receipts && ['duplicate_row','personal_reconciliation_required'].includes(error.code)) {
      // Mixed catalog identities cannot prevent independent rows from saving.
      if (chunk.rows.length>1) {
        const half=Math.ceil(chunk.rows.length/2);
        job.chunks.splice(0,1,...[chunk.rows.slice(0,half),chunk.rows.slice(half)].map(rows=>({key:crypto.randomUUID(),rows})));
      } else {
        job.outcomes[chunk.rows[0].key]={state:'held',reason:error.code};
        job.counts.failed++;
        job.chunks.shift();
      }
    } else {
      job.error=error.message;
      if ([400,401,403,404,409].includes(error.status)) job.paused=true;
      else {
        job.retryAt=Date.now()+retryDelay(error,chunk.failures??0);
        chunk.failures=(chunk.failures??0)+1;
        if (chunk.failures>=6) job.paused=true;
      }
    }
  }
  await put('settings',job);
  return publicGameJob(job);
}

export async function gameCleanupEvidence(account,keys,action) {
  const selected=new Set(keys);
  if (!selected.size) return new Map();
  const requirePage=action!=='duplicates'||(await readSavedWorkCapabilities(account))?.gameInterests?.privateDetails===true;
  const [interests,tracked]=await Promise.all([
    freshInterestEvidence(account,keys,{includeTracked:requirePage}),
    readFreshGameTracking(account),
  ]);
  const eligible=new Map(), ambiguous=new Set(), seen=new Set();
  for (const row of tracked) {
    const {media,progress,lastPlayedVersion}=row.value;
    const refs=new Set(media.externalRefs?.filter(ref=>ref.provider==='F95'||action==='duplicates'&&ref.provider==='ITCHIO')
      .map(ref=>sourceKey(ref.provider,ref.externalId)).filter(key=>selected.has(key)));
    if (!refs.size) continue;
    for (const key of refs) {
      if (seen.has(key)) ambiguous.add(key);
      seen.add(key);
    }
    let positive=progress>0||Boolean(lastPlayedVersion?.value);
    if (action==='existing-progress'&&!positive) {
      const history=await accountGameHistory(account,row.id).catch(()=>null);
      positive=history?.trackingId===row.id&&history.events.some(event=>['played','saved','completed'].includes(event.kind));
    }
    for (const key of refs) {
      const proof=interests.get(key);
      if (action==='saved-interests'||action==='existing-progress'&&!positive||
          requirePage&&key.startsWith('game:f95:')&&(!proof||proof.trackingId!==row.id||proof.mediaId!==media.id)||
          action!=='duplicates'&&!proof?.links.length) continue;
      if (action!=='duplicates'&&await accountGameSourceClaim(account,row.id,key.slice('game:f95:'.length))
          .catch(()=>null)!=='verified') continue;
      if (eligible.has(key)) ambiguous.add(key);
      else eligible.set(key,{trackingId:row.id,mediaId:media.id,revision:row.revision,sourceKey:key,
        ...(action!=='duplicates'&&{sourceRevision:proof.revision,interestId:proof.interestId,links:proof.links,catalog:proof.catalog})});
    }
  }
  for (const key of ambiguous) eligible.delete(key);
  // Neither a private watchlist entry nor a cached success is a current
  // canonical game binding. Surplus copies use a live survivor in Game Inbox.
  return eligible;
}
