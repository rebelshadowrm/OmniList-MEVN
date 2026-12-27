import {accountGameHistory,enrollAccountGames,readDesktopInventory,
  readGameProof,retryDelay} from './account.js';
import {digest} from './archive.js';

const holds={
  ambiguous:'More than one account record matches this thread.',
  unverified:'The source claim or shared game is still unverified.',
  unavailable:'The Website could not verify current tracking.',
  incomplete:'The saved page needs a description, version or archived artwork.',
};
const review=reason=>({state:'review',reason,actions:[]});
// Older servers omit the scoped tracking fields. Never infer a close action
// from a missing response or mistake it for a new game.
function currentTracking(proof) {
  const value=proof?.tracking;
  return value && typeof proof.status==='string' &&
    (value.progress===null||Number.isFinite(value.progress)&&value.progress>=0) &&
    [value.installedVersion,value.lastPlayedVersion].every(v=>v===null||typeof v==='string'&&v.trim());
}

export function confirmedLocal(row) {
  return Boolean(row&&!row.ambiguous&&!row.saveOnly&&(row.installed||row.played&&(row.playedVersion||row.playedStatus)));
}

function classify(proof,pc) {
  if (!proof) return review(holds.unavailable);
  if (holds[proof.state]) return review(holds[proof.state]);
  if (proof.state!=='missing'&&!proof.pageReady) {
    const missing=proof.missing?.filter(field=>['version','description','artwork'].includes(field));
    return review(missing?.length?'Page missing '+missing.join(', ')+'.':holds.incomplete);
  }
  const local=pc?.records.get(proof.thread);
  if (local?.ambiguous) return review('Multiple Desktop mappings need review.');
  if (local?.saveOnly) return review('Only a save trace is present. Confirm the installation in Desktop.');
  if (proof.state==='tracked') {
    if (!currentTracking(proof)) return review('Current progress unavailable. Check the Website connection and scan again.');
    const started=proof.tracking.progress>0||proof.tracking.lastPlayedVersion||['playing','completed','caught-up'].includes(proof.status);
    return {state:'tracked',reason:'In My List · '+proof.status+' · '+proof.version,
      actions:[started?'progress':'tracked']};
  }
  if (confirmedLocal(local)) {
    const evidence=[local.installed&&('Installed'+(local.version?' '+local.version:'')),
      local.played&&('Played'+(local.playedVersion?' '+local.playedVersion:'')),
      local.playedStatus,proof.version&&'Latest '+proof.version].filter(Boolean);
    return {state:local.installed?'installed':'played',reason:evidence.join(' · '),actions:['installed']};
  }
  if (local?.played) return review('Desktop has no confirmed played version or play status.');
  if (local && !local.installed) return review('Desktop has a mapping with no confirmed installation.');
  return {state:pc?.complete?'new':'untracked',reason:pc?.complete?'No matching F95 ID in My List or Desktop.':
    'No matching F95 ID in My List. Desktop coverage is incomplete. You can add this game and keep its tab open.',
    actions:['planning']};
}

// A failed page must not turn every other page into a failed lookup or
// silently turn an unchecked thread into a new game.
async function scanProofs(account,threads,progress) {
  const proofs=new Map();
  for (let start=0;start<threads.length;start+=100) {
    const batch=threads.slice(start,start+100);
    progress?.({batch:1+start/100,batches:Math.ceil(threads.length/100),threads:threads.length});
    const page=await readGameProof(account,batch).catch(()=>null);
    if (!page) continue;
    for (const [thread,proof] of page) proofs.set(thread,proof);
  }
  return proofs;
}

export async function inspectGames(account,threads,progress) {
  const warnings=[];
  const [pc,proofs]=await Promise.all([
    readDesktopInventory(account).catch(()=>null),
    scanProofs(account,threads,progress),
  ]);
  const coverage=!pc?'unavailable':pc.reason??(pc.complete?'complete':'partial');
  if (!pc?.complete) warnings.push('Desktop coverage is incomplete. You can add games missing from My List. Their tabs stay open until the installation check is complete.');
  const unchecked=threads.length-proofs.size;
  if (unchecked) warnings.push('Account check unavailable for '+unchecked+' of '+threads.length+' threads. Scan again to retry.');
  const info=new Map();
  for (const thread of threads) {
    const proof=proofs?.get(thread);
    info.set(thread,{...classify(proof,pc),proof,local:pc?.records.get(thread)});
  }
  return {info,warnings,comparison:{
    coverage,complete:pc?.complete===true,checked:threads.length-unchecked,
    accountMatches:[...info.values()].filter(row=>row.proof?.state==='tracked').length,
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

export async function verifyGame(account,proof,task) {
  if (!proof || proof.state!=='tracked'||!proof.pageReady||proof.verification!=='verified') return holds.unverified;
  if (task && (!task.binding||!proof.claimed||Object.keys(task.binding).some(k=>proof[k]!==task.binding[k]))) {
    return task.error||'The saved entry changed before verification.';
  }
  if (!currentTracking(proof)) return 'Current tracking does not match the saved game.';
  if (task) {
    if (!task.created) return 'The new entry needs a fresh account check.';
    const {patch,history}=task.row;
    if (proof.visibility!==patch.visibility||proof.status!==patch.status) return 'The new My List entry could not be confirmed.';
    if (['installedVersion','lastPlayedVersion'].some(key=>patch[key]&&proof.tracking[key]!==patch[key].value)) {
      return 'Installed or played version did not match Desktop.';
    }
    if (history?.length) {
      const {events}=await accountGameHistory(account,proof.trackingId);
      if (history.some(e=>!events.some(v=>v.eventKey===e.eventKey&&e.occurredAt===v.occurredAt&&
          v.kind===e.kind&&v.version?.value===e.version.value))) return 'Played history could not be confirmed.';
    }
  }
}
