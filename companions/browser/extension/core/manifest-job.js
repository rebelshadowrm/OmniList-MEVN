import {readSavedWorkCapabilities,retryDelay} from './account.js';
import {accountKey,visibleToAccount} from './account-scope.js';
import {digest} from './archive.js';
import {captureBrowser} from './browser.js';
import {describe} from './adapters.js';
import {summarizeImport} from './import-summary.js';
import {get,put,transaction} from './db.js';
import {beginGameJob,gameJobStatus,pauseGameJob} from './game-enrollment.js';
import {indexGroups,keepOpenReason,protectionPolicy} from './keep-open.js';
import {saveManifestReading} from './library.js';
import {beginReadingJob,pauseReadingJob,readReadingJob,retryFailedCaptures,retryableCapture} from './reading-batch.js';

const manifestId=account=>'selected-manifest|'+accountKey(account);

export async function manifestStatus(account) {
  const manifest=await get('settings',manifestId(account));
  if (!manifest) return null;
  const reading=manifest.reading && await readReadingJob(account);
  const games=manifest.games && await gameJobStatus(account);
  const readingJob=reading?.archiveId===manifest.archiveId?reading:null;
  const gameJob=games?.archiveId===manifest.archiveId?games:null;
  return {archiveId:manifest.archiveId,counts:manifest.counts,paused:manifest.paused||readingJob?.paused||gameJob?.paused,
    error:manifest.error,retryAt:manifest.retryAt,
    reading:readingJob,games:gameJob,done:(!manifest.reading||readingJob?.saved||readingJob?.finished)&&
      (!manifest.games||gameJob?.done),pendingSetup:manifest.reading&&!readingJob||manifest.games&&!gameJob};
}

export async function manifestReceipt(account) {
  const manifest=await get('settings',manifestId(account));
  if (!manifest) throw new Error('No Scan & Sync receipt is available for this account.');
  const archive=await get('archives',manifest.archiveId);
  if (!archive||archive.checksum!==manifest.checksum||await digest(archive.archive)!==manifest.checksum) {
    throw new Error('The linked recovery archive is missing or has changed.');
  }
  const owner=accountKey(account), id='reading-batch|'+owner;
  const same=row=>row?.archiveId===manifest.archiveId?row:null;
  const reading=same(await get('settings',id));
  const games=same(await get('settings','f95-enrollment|'+owner));
  const keys=new Set(Object.values(reading?.captureLinks??{}).map(link=>link.sourceKey));
  const sources=await transaction(['settings'],'readonly',async stores=>{
    const table=stores('settings');
    return new Map(await Promise.all([...keys].map(async key=>[key,await table.get(id+'|source|'+key)])));
  });
  const trace=summarizeImport(manifest,archive.archive,reading,games,sources);
  const read=trace.occurrences.filter(row=>row.verified&&!row.key?.startsWith('game:'));
  trace.summary.exactReadingOccurrences=read.filter(row=>!row.rewritten).length;
  trace.summary.rewrittenReadingOccurrences=read.filter(row=>row.rewritten).length;
  const canRetry=Boolean(reading?.incremental&&(reading.saved||reading.finished));
  for (const row of trace.occurrences) {
    if (canRetry && retryableCapture.has(row.reason)) {
      row.retryable=true;
      row.retryAt=reading.readerRetryAt;
    }
  }
  return {format:'omnilist.scan-sync-receipt',version:1,archiveId:manifest.archiveId,
    archiveChecksum:manifest.checksum,backupVerified:Boolean(archive.verifiedAt),counts:manifest.counts,migration:reading?.migration,
    reading:[...(reading?.completedParts??[]),...(reading?.deferredParts??[]),reading].map(part=>part?.receipt).filter(Boolean),
    games:games?.counts,...trace};
}

export async function retryManifest(account,archiveId) {
  const receipt=await manifestReceipt(account);
  if (receipt.archiveId!==archiveId || !receipt.occurrences.some(o=>o.retryable)) {
    throw new Error('Refresh the summary before retrying this capture.');
  }
  await retryFailedCaptures(account,archiveId);
  return manifestStatus(account);
}

export async function beginManifest(account,{windowId,selection,allowProviders=false,archiveId}={}) {
  const owner=accountKey(account), id=manifestId(account);
  const previous=await manifestStatus(account);
  if (previous&&!previous.done) {
    if (selection||archiveId) throw new Error('Resume the pending frozen capture in Settings before selecting another.');
    return resumeManifest(account);
  }
  const readingPending=await readReadingJob(account);
  const gamePending=await gameJobStatus(account);
  if (readingPending&&!readingPending.saved&&!readingPending.finished ||
      gamePending&&!gamePending.done) throw new Error('Finish the pending account sync before starting another capture.');
  const archived=archiveId ? await get('archives',archiveId) :
    await captureBrowser(selection?{mode:'selected',selection}:{mode:'window',selection:windowId},owner);
  if (!archived || !visibleToAccount(archived,owner)||await digest(archived.archive)!==archived.checksum) throw new Error('The selected tab capture could not be verified.');
  const {archive}=archived;
  if (archiveId&&previous?.archiveId===archiveId&&previous.done) {
    const prior=await get('settings',id);
    if (prior.checksum===archived.checksum&&prior.allowProviders===allowProviders) return previous;
  }
  const occurrences=await saveManifestReading(archive,owner);
  const config=await get('settings','preferences');
  const groups=indexGroups(archive.groups);
  const policy=protectionPolicy(config?.keepOpen);
  const readingKeys=new Set(), gameKeys=new Set(), counts={total:archive.tabs.length};
  for (const tab of archive.tabs) {
    let outcome=occurrences[tab.id];
    if (!outcome) {
      const game=describe(tab.url,tab.title);
      const protection=keepOpenReason(tab,groups,policy);
      if (!tab.pendingUrl && game?.source==='F95' && !protection) outcome={state:'captured-game',key:game.key};
      else outcome={state:tab.omittedReason==='sign-in-link'?'sign-in-link':tab.pendingUrl?'pending-navigation':tab.pinned || protection?.match(/^Kept open|^F95 listings/u)?
        'protected':game?.kind==='game'?'unsupported-game':'unrelated-or-unsupported'};
    }
    if (outcome.state==='captured-reading'||outcome.state==='captured-game') {
      const keys=outcome.state==='captured-reading'?readingKeys:gameKeys;
      if (keys.has(outcome.key)) outcome={...outcome,state:'duplicate-occurrence'};
      keys.add(outcome.key);
    }
    counts[outcome.state]=(counts[outcome.state]??0)+1;
    occurrences[tab.id]=outcome;
  }
  await put('settings',{id,archiveId:archive.id,checksum:archived.checksum,occurrences,counts,
    reading:Boolean(readingKeys.size),games:Boolean(gameKeys.size),allowProviders});
  return resumeManifest(account);
}

export async function resumeManifest(account) {
  const manifest=await get('settings',manifestId(account));
  if (!manifest) return null;
  const {archiveId}=manifest;
  const archived=await get('archives',archiveId);
  if (!archived||!visibleToAccount(archived,accountKey(account))||archived.checksum!==manifest.checksum||await digest(archived.archive)!==manifest.checksum) {
    throw new Error('The frozen capture could not be verified.');
  }
  if (manifest.retryAt>Date.now()) return manifestStatus(account);
  // Only after the complete selection is durable may the first Website probe run.
  // One decision covers both job types. A restart uses the same frozen archive.
  let capabilities;
  try {
    capabilities=await readSavedWorkCapabilities(account);
  } catch (error) {
    const failures=(manifest.failures??0)+1;
    const paused=failures>=5||[400,401,403,409].includes(error.status);
    await put('settings',{...manifest,paused,failures,retryAt:Date.now()+retryDelay(error,failures-1),
      error:paused?'Website unavailable. Capture kept on this device. Resume when connected.':
        'Website waking or unavailable. The selection is saved on this device.'});
    return manifestStatus(account);
  }
  if (manifest.reading&&capabilities?.readingBatch!==true||manifest.games&&capabilities?.gameEnrollment!==true) {
    await put('settings',{...manifest,paused:true,error:'The Website has not enabled all selected workflows. Capture kept locally.'});
    return manifestStatus(account);
  }
  if (manifest.reading) await beginReadingJob(account,manifest.allowProviders,true,archiveId,capabilities);
  if (manifest.games) await beginGameJob(account,archiveId,capabilities);
  if (manifest.paused||manifest.error) await put('settings',{...manifest,paused:false,failures:0,error:undefined,retryAt:undefined});
  return manifestStatus(account);
}

export async function pauseManifest(account) {
  const manifest=await get('settings',manifestId(account));
  if (!manifest) return null;
  if (manifest.reading) await pauseReadingJob(account,manifest.archiveId);
  if (manifest.games && (await gameJobStatus(account))?.archiveId===manifest.archiveId) await pauseGameJob(account);
  await put('settings',{...manifest,paused:true});
  return manifestStatus(account);
}
