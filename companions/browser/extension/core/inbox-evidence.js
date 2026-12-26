import {accountGameHistory,accountGameSourceClaim,enrollAccountGames,readDesktopInventory,
  readFreshGameTracking,readGameProof,retryDelay} from './account.js';
import {digest} from './archive.js';

const holds={
  ambiguous:'More than one account record matches this thread.',
  unverified:'The source claim or shared game is still unverified.',
  unavailable:'The Website could not verify current tracking.',
  incomplete:'The saved page needs a description, version or archived artwork.',
};
const review=reason=>({state:'review',reason,actions:[]});
const exact=(media,id)=>media&&!media.provisional&&media.workState!=='details-under-review'&&
  media.externalRefs?.some(ref=>ref.domain==='GAME'&&ref.provider==='F95'&&ref.externalId===id);
const matches=(proof,row)=>row&&row.id===proof.trackingId&&row.revision===proof.trackingRevision&&
  row.value.media.id===proof.mediaId&&exact(row.value.media,proof.thread)&&row.value.visibility===proof.visibility;

export function confirmedLocal(row) {
  return Boolean(row&&!row.ambiguous&&!row.saveOnly&&(row.installed||row.played&&(row.playedVersion||row.playedStatus)));
}

function classify(proof,pc,tracked) {
  if (!proof) return review(holds.unavailable);
  if (holds[proof.state]) return review(holds[proof.state]);
  if (proof.state!=='missing'&&!proof.pageReady) {
    const missing=proof.missing?.filter(field=>['version','description','artwork'].includes(field));
    return review(missing?.length?'Page missing '+missing.join(', ')+'.':holds.incomplete);
  }
  const local=pc?.records.get(proof.thread);
  if (local?.ambiguous) return review('Multiple Desktop mappings need review.');
  if (local?.saveOnly) return review('Only a save trace is present. Confirm the installation in Desktop.');
  const rows=tracked.filter(row=>exact(row.value.media,proof.thread)||
    proof.mediaId&&row.value.media.id===proof.mediaId);
  if (proof.state==='tracked') {
    if (rows.length!==1||!matches(proof,rows[0])) return review('Tracking or its exact F95 reference changed. Sync and retry.');
    return {state:'tracked',reason:'In My List · '+proof.status+' · '+proof.version,
      actions:['tracked']};
  }
  if (rows.length) return review('The account and saved page disagree.');
  if (confirmedLocal(local)) {
    const evidence=[local.installed&&('Installed'+(local.version?' '+local.version:'')),
      local.played&&('Played'+(local.playedVersion?' '+local.playedVersion:'')),
      local.playedStatus,proof.version&&'Latest '+proof.version].filter(Boolean);
    return {state:local.installed?'installed':'played',reason:evidence.join(' · '),actions:['installed']};
  }
  if (local?.played) return review('Desktop has no confirmed played version or play status.');
  if (local && !local.installed) return review('Desktop has a mapping with no confirmed installation.');
  if (proof.state==='available'&&proof.pageReady&&proof.watchlist?.id&&Number.isSafeInteger(proof.watchlist.revision)) {
    return {state:'archived',reason:'Saved privately with a full OmniList page. No play status required.',
      actions:['archived','planning']};
  }
  return {state:pc?.complete?'new':'untracked',reason:pc?.complete?'No matching F95 ID in My List or Desktop.':
    'No matching F95 ID in My List. Desktop coverage is incomplete. You can add this game and keep its tab open.',
    actions:['planning']};
}

// A failed page must not turn every other page into a failed lookup or
// silently turn an unchecked thread into a new game.
async function scanProofs(account,threads) {
  const proofs=new Map();
  for (let start=0;start<threads.length;start+=100) {
    const page=await readGameProof(account,threads.slice(start,start+100)).catch(()=>null);
    if (!page) continue;
    for (const [thread,proof] of page) proofs.set(thread,proof);
  }
  return proofs;
}

export async function inspectGames(account,threads) {
  const warnings=[];
  const [pc,proofs,tracked]=await Promise.all([
    readDesktopInventory(account).catch(()=>null),
    scanProofs(account,threads),
    threads.length?readFreshGameTracking(account).catch(()=>null):[],
  ]);
  const coverage=!pc?'unavailable':pc.reason??(pc.complete?'complete':'partial');
  if (!pc?.complete) warnings.push('Desktop coverage is incomplete. You can add games missing from My List. Their tabs stay open until the installation check is complete.');
  // A slow full-list sync must not mask independently verified private
  // pages. Never infer an absent tracking row from a failed sync.
  const privatePage=p=>p?.state==='available'&&p.pageReady&&p.watchlist?.id&&Number.isSafeInteger(p.watchlist.revision);
  const unchecked=threads.length-(tracked?proofs.size:[...proofs.values()].filter(privatePage).length);
  if (unchecked) warnings.push('Account check unavailable for '+unchecked+' of '+threads.length+' threads. Scan again to retry.');
  const info=new Map();
  for (const thread of threads) {
    const proof=proofs?.get(thread);
    const decision=classify(tracked||privatePage(proof)?proof:null,pc,tracked??[]);
    if (!tracked) decision.actions=decision.actions.filter(name=>name==='archived');
    info.set(thread,{...decision,proof,local:pc?.records.get(thread)});
  }
  return {info,warnings,comparison:{
    coverage,complete:pc?.complete===true,checked:threads.length-unchecked,
    accountMatches:tracked?[...info.values()].filter(row=>row.proof?.state==='tracked').length:0,
    desktopMatches:[...info.values()].filter(row=>confirmedLocal(row.local)).length,
  }};
}

export async function makeSave(thread,action,local) {
  const patch={visibility:'public',status:'planning'};
  const history=[];
  if (action==='installed') {
    if (!confirmedLocal(local)) throw Error('Refresh Desktop evidence before linking this game.');
    if (local.played) patch.status=local.playedStatus??'playing';
    if (local.installed&&local.version) patch.installedVersion={value:local.version};
    if (local.playedVersion) patch.lastPlayedVersion={value:local.playedVersion};
    if (local.playedAt&&local.playedVersion) {
      history.push({kind:'played',eventKey:'desktop-'+await digest([thread,local.playedAt,local.playedVersion]),
        occurredAt:local.playedAt,version:{value:local.playedVersion}});
    }
  }
  // Never publish tab text, slugs, local paths, or return links as catalog data.
  const media={kind:'GAME',title:'F95 thread '+thread,allowPublicPlaceholder:true,
    externalRefs:[{provider:'F95',domain:'GAME',externalId:thread}]};
  return {thread,action,key:crypto.randomUUID(),row:{baseRevision:0,media,patch,...(history.length&&{history})},attempts:0};
}

function validateReceipt(task,result) {
  const {outcome,state}=result??{};
  const saved=outcome?.saved;
  if (result?.row!==0 || !['saved','skipped'].includes(state) || !saved ||
      !/^[a-f\d]{24}$/i.test(saved.mediaId) || !/^[a-f\d]{24}$/i.test(saved.trackingId) ||
      !Number.isSafeInteger(saved.trackingRevision) || saved.trackingRevision<1 ||
      saved.trackingId!==(task.trackingId??saved.trackingId)) return 'Invalid or conflicting enrollment receipt.';
  if (state==='skipped'&&!task.created) return 'This entry was already saved elsewhere. Refresh and review the current game.';
  if (state==='saved') {
    if (saved.tracking?.visibility!==task.row.patch.visibility||saved.tracking.status!==task.row.patch.status||
        (task.row.history??[]).some(event=>!result.acceptedEventKeys?.includes(event.eventKey))) {
      return 'The Website did not confirm the requested My List entry and history.';
    }
    task.created=true;
  }
  task.trackingId=saved.trackingId;
  if (outcome.state==='tentative' && outcome.resolution==='retryable' && task.attempts<6) {
    task.key=crypto.randomUUID();
    task.retryAt=Math.max(Date.now()+retryDelay({},task.attempts-1),Date.parse(outcome.retryAt)||0);
    return;
  }
  if (outcome.state!=='linked'||outcome.resolution!=='identified'||saved.workState!=='identified'||
      !saved.providerRefs?.some(ref=>ref.provider==='F95'&&ref.domain==='GAME'&&ref.externalId===task.thread)) {
    return 'Saved for review. The Website has not verified this thread ('+(outcome.resolution||'unknown')+').';
  }
  task.binding={mediaId:saved.mediaId,trackingId:saved.trackingId,trackingRevision:saved.trackingRevision};
}

// Keep one durable idempotency key through lost replies. A completed provider
// deferral needs a fresh key to perform another lookup on the same identity.
export async function submitGame(account,task) {
  task.attempts++;
  delete task.retryAt;
  try {
    const reply=await enrollAccountGames(account,[task.row],task.key);
    task.error=validateReceipt(task,reply?.results?.length===1?reply.results[0]:null);
  } catch (error) {
    if (task.attempts<6 && (!error.status || error.status===429 || error.status>=500)) {
      task.retryAt=Date.now()+retryDelay(error,task.attempts-1);
    } else task.error='Enrollment could not be verified. Review this game before retrying.';
  }
}

export async function verifyGame(account,proof,task,tracking) {
  if (!proof || proof.state!=='tracked'||!proof.pageReady||proof.verification!=='verified') return holds.unverified;
  if (task && (!task.binding||!proof.claimed||Object.keys(task.binding).some(k=>proof[k]!==task.binding[k]))) {
    return task.error||'The saved entry changed before verification.';
  }
  if (tracking&&!matches(proof,tracking.get(proof.trackingId))) return 'Current tracking does not match the saved game.';
  if (proof.claimed && await accountGameSourceClaim(account,proof.trackingId,proof.thread)!=='verified') return holds.unverified;
  if (task) {
    if (!task.created||!tracking) return 'The new entry needs a fresh account check.';
    const {patch,history}=task.row;
    if (proof.visibility!==patch.visibility||proof.status!==patch.status) return 'The new My List entry could not be confirmed.';
    const value=tracking?.get(proof.trackingId)?.value;
    if (tracking && ['installedVersion','lastPlayedVersion'].some(key=>patch[key]&&value?.[key]?.value!==patch[key].value)) {
      return 'Installed or played version did not match Desktop.';
    }
    if (history?.length) {
      const {events}=await accountGameHistory(account,proof.trackingId);
      if (history.some(e=>!events.some(v=>v.eventKey===e.eventKey&&e.occurredAt===v.occurredAt&&
          v.kind===e.kind&&v.version?.value===e.version.value))) return 'Played history could not be confirmed.';
    }
  }
}
