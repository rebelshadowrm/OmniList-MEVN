import {advanceReadingJob,approveReadingGroup,beginReadingJob,confirmReadingJob,readReadingJob,readingMigrationChoices,readingReviewPage,readingReviewSource,reviewReadingJob,verifiedReadingCleanup} from './core/reading-batch.js';
import {automaticStatus,automaticStep,recognizedNavigation,resolvedAutomaticChoice,startAutomatic} from './core/automatic-linking.js';
import {deferReadingChoice} from './core/reading-assistance.js';
import {readerWakeDelay} from './core/reader-pacing.js';
import {registerAssistance,disableAssistance,forgetAssistance,assistanceStatus} from './core/f95-assist.js';
import {feedAlarm,manageFeed,rescheduleFeeds,runScheduledFeed} from './core/feed-service.js';
import {all, get,transaction} from './core/db.js';
import {checkPrivateAliases,loadPrivateAliasCache,privateAliasCache,privateAliasSources} from './core/private-aliases.js';
import {readingBatchRequest,matchReadingSource,readReadingInventory,readReadingObservations,readSavedWorkCapabilities,readingEnrichment,readingEnrichmentQueue,searchReadingAlias,searchReadingProviders,supportsReadingEnrichment,supportsReviewedReading} from './core/account.js';
import {confirmInventorySave,prepareInventorySave} from './core/reading-inventory.js';
import {confirmExactReadingResume,confirmReviewedReadingSave,inspectExactReadingResume,openExactReadingResume,prepareReviewedReadingSave,reviewExactReadingResume} from './core/exact-resume.js';
import {captureBrowser, cleanupPreview, closePreview, inspectBrowser, noteCleanupNavigation, restoreArchive, saveCleanupProtection} from './core/browser.js';
import {describe, describeOfficialReader} from './core/adapters.js';
import {digest, webUrl} from './core/archive.js';
import {canReadUrl, grantedReaderOrigins, readerPattern} from './core/reader-access.js';
import {recordReading, rememberOfficialTabs} from './core/library.js';
import {accountKey, cachedAccountLibrary, compareAccountGames, editEntry, forgetReadingScope, pullAccount, refreshReadingScope, saveAccountGames, syncOne, linkRemote, listRemote, matchRemote, queueAccountTitle, queueCollection, resolveCollectionConflict, resolveConflict} from './core/account.js';
import {privateRulesForAccount,visibleToAccount} from './core/account-scope.js';
import {reviewReadingLookup,serialCatalogMatches} from './core/reading-lookup.js';
import {backupPrivateReading,restorePrivateReading} from './core/transfer.js';
import {accountOperation, beginLink, cancelLink, checkLink, checkWebsite, disconnectLink, linkedAccount, linkedIdentity, linkedStatus, openLinkPage, storeLinkResult} from './core/linked-account.js';
import {setGameState} from './core/games.js';
import {scanInbox,planInbox,applyInbox,closeInbox,resumeInbox,discardInbox,readInboxRecovery} from './core/game-inbox.js';
import {temporaryShelfFailure,cachedLinkedReading,refreshLinkedReading,linkedHistory,openLinkedReading,readingReview,setReadingFavorite} from './core/linked-reading.js';
import {readDecisions,readEditionDecisions,readReadingIssues,decideReading} from './core/reading-decisions.js';
import {listReadingRecovery,restoreReadingRecovery} from './core/reading-recovery.js';
import {advanceReadingMatches,closeVerifiedReading,currentReadingPlan,previewReadingMatches,
  parseReadingPosition,previewVerifiedReading} from './core/reading-review.js';
import {advanceInterests,beginInterests,interestStatus,refreshInterestPages,retryInterestsLater,stopInterests} from './core/game-interests.js';
import {refreshReadingLinks,saveReadingLink} from './core/reading-links.js';
import {advanceGameJob,beginGameJob,gameJobStatus,pauseGameJob} from './core/game-enrollment.js';
import {beginManifest,manifestReceipt,manifestStatus,pauseManifest,resumeManifest,retryManifest} from './core/manifest-job.js';
import {queueSavedReadingChoice,queueSavedReadingVisit,reviewSavedReadingConflict,syncSavedReadingProgress} from './core/saved-reading-progress.js';
import {backlogGroups, captureBacklog} from './core/backlog-browser.js';
import {confirmPrivateReading, inspectPrivateReading, manageReadingPermission, observePrivateSource, openSavedPrivateSource, preparePrivateReading, privateProgressOptions, privateReadingCandidates, readReadingPermission} from './core/private-reading.js';

let operations = Promise.resolve();
const accountChanged = () => {
  void chrome.runtime.sendMessage({type:'linked-account-changed'}).catch(()=>{});
  void rescheduleFeeds().catch(()=>{});
};
const linkChanged = () => void chrome.runtime.sendMessage({type:'device-link-changed'}).catch(() => {});
const readingAlarmPrefix='omnilist-reading-batch|';
const readingAlarmName=owner=>readingAlarmPrefix+owner;
const readingDrainAttempts=6, readingDrainWindowMs=20000;
const accountCleanupContext=account=>({owner:accountKey(account),evidence:(items,action,archiveId)=>
  verifiedReadingCleanup(account,items,archiveId)});
const gameAlarmPrefix='omnilist-f95-enrollment|';
const inboxAlarmPrefix='omnilist-f95-inbox|';
const interestAlarmPrefix='omnilist-game-interests|';
let interestTimer;
const manifestAlarmPrefix='omnilist-manifest-setup|';
let manifestTimer;
let gameTimer;
let inboxTimer;
let readingTimer;
const linkAlarm = 'omnilist-device-link';
let linkTimer;
const automaticAlarm='omnilist-automatic-linking';
let automaticTimer,scanTimer,queuedScan;
const automaticChanged=(owner,complete=false)=>void chrome.runtime.sendMessage({type:'automatic-links-changed',owner,complete}).catch(()=>{});
async function nextAutomatic(owner,delay) {
  clearTimeout(automaticTimer);
  if (delay==null) {
    await chrome.alarms.clear(automaticAlarm).catch(()=>{});
    return;
  }
  // Set the alarm before starting network work. It survives MV3 suspension.
  await chrome.alarms.create(automaticAlarm,{when:Date.now()+Math.max(30000,delay)});
  if (delay<30000) automaticTimer=setTimeout(()=>void accountOperation(()=>tickAutomatic(owner)).catch(()=>{}),delay);
}
async function tickAutomatic(expectedOwner) {
  const {account}=await linkedStatus();
  if (!account) return nextAutomatic(null,null);
  const owner=accountKey(account);
  if (expectedOwner&&expectedOwner!==owner) return;
  await chrome.alarms.create(automaticAlarm,{when:Date.now()+60000});
  const delay=await automaticStep(await readingBatchAccount(owner));
  await nextAutomatic(owner,delay);
  automaticChanged(owner,delay==null);
}
async function requestAutomatic(owner,enabled,scope) {
  await localAccount(owner);
  const running=await startAutomatic(owner,enabled,scope);
  await nextAutomatic(owner,running?100:null);
  automaticChanged(owner);
}
async function initialAutomatic(owner) {
  const marker=owner+'|'+chrome.runtime.getManifest().version;
  if ((await chrome.storage.session.get('initialAutomatic')).initialAutomatic===marker) return;
  await requestAutomatic(owner);
  await chrome.storage.session.set({initialAutomatic:marker});
}
async function changedReader(url) {
  const {account}=await linkedStatus();
  if (!account) return;
  const owner=accountKey(account);
  const scope=url?await recognizedNavigation(owner,url):'reading';
  if (!scope) return;
  if (queuedScan?.owner!==owner) queuedScan={owner,scope,until:Date.now()+4500};
  else if (queuedScan.scope!==scope) queuedScan.scope='all';
  clearTimeout(scanTimer);
  scanTimer=setTimeout(()=>{
    const pending=queuedScan;
    queuedScan=null;
    void accountOperation(()=>requestAutomatic(pending.owner,undefined,pending.scope)).catch(()=>{});
  },Math.min(900,Math.max(0,queuedScan.until-Date.now())));
}

async function scheduleLink(pending) {
  clearTimeout(linkTimer);
  if (!pending) {
    await chrome.alarms.clear(linkAlarm).catch(() => {});
    return;
  }
  const delay = Math.max(50,Math.min(pending.nextAt,pending.expiresAt)-Date.now()+40);
  linkTimer = setTimeout(() => void accountOperation(pollLink).catch(() => {}),delay);
  // The timer handles short intervals. An alarm resumes polling if MV3 suspends the worker.
  try { await chrome.alarms.create(linkAlarm,{delayInMinutes:Math.max(.5,delay/60000)}); } catch { /* Browser timer remains active. */ }
}

async function pollLink() {
  let result;
  try { result = await checkLink(); }
  catch { result = {state:'error'}; }
  await scheduleLink(result.pending);
  if (['idle','pending'].includes(result.state)) return result;
  if (result.state === 'connected') {
    result.libraryReady = await refreshSignedInLibrary().catch(() => false);
    if (result.libraryReady) await chrome.storage.session.set({websiteStartupRead:accountKey(result.account)});
    await initialAutomatic(accountKey(result.account)).catch(()=>{});
  }
  await storeLinkResult({state:result.state,libraryReady:result.libraryReady === true});
  if (result.state === 'connected') accountChanged();
  linkChanged();
  return result;
}
async function refreshSignedInLibrary() {
  if (!(await linkedStatus()).account) return false;
  return pullAccount(await linkedAccount(),fetch,50);
}
async function resumeProfileAccount() {
  const {account} = await linkedStatus();
  if (!account) return;
  const owner = accountKey(account);
  const {websiteStartupRead} = await chrome.storage.session.get('websiteStartupRead');
  await initialAutomatic(owner);
  if (websiteStartupRead === owner) return;
  try {
    if (await refreshSignedInLibrary()) await chrome.storage.session.set({websiteStartupRead:owner});
  } finally {
    accountChanged();
  }
}
async function checkReadingScope() {
  const {account} = await linkedStatus();
  if (!account) return false;
  const connection = await linkedAccount().catch(() => null);
  // Reviewed saves work on hosts without legacy private-reading grants.
  // pullAccount verifies any newly advertised device scope before caching it.
  const checkpoint = await get('settings', 'sync|' + accountKey(account)).catch(() => null);
  const unscoped = checkpoint?.lastCompleteAt && checkpoint.rebuilding === false &&
    checkpoint.scope === null && checkpoint.deviceId == null;
  const permission = connection && !unscoped ? await readReadingPermission(connection).catch(() => null) : null;
  return refreshReadingScope(connection ?? account,permission).catch(() => false);
}
async function accountLibrary(checkScope = true) {
  if (checkScope) await checkReadingScope();
  const {account} = await linkedStatus();
  const enrichmentAvailable = account && new URL(account.origin).hostname === '127.0.0.1' &&
    await linkedAccount().then(supportsReadingEnrichment).catch(() => false);
  return {account,rows:account ? await cachedAccountLibrary(account) : [],enrichmentAvailable:Boolean(enrichmentAvailable)};
}
function serialized(work) {
  const next = operations.then(work);
  operations = next.catch(() => {});
  return next;
}

function rememberOpenReaders(tabs) {
  return accountOperation(async () => {
    const {account} = await linkedStatus();
    const changed = await rememberOfficialTabs(tabs,account ? accountKey(account) : null);
    if (changed) void chrome.runtime.sendMessage({type:'official-library-changed'}).catch(() => {});
  });
}

async function scanOpenReaders() {
  await rememberOpenReaders(await chrome.tabs.query({windowType:'normal'}));
}

async function configureReaders() {
  const config = await get('settings', 'preferences');
  const registered = await chrome.scripting.getRegisteredContentScripts({ids: ['reader']});
  const matches = (await grantedReaderOrigins(config)).map(readerPattern);
  if (!matches.length && registered.length) await chrome.scripting.unregisterContentScripts({ids: ['reader']});
  if (!matches.length) return;
  const script = {id: 'reader', matches, js: ['reader.js'], runAt: 'document_idle', persistAcrossSessions: true};
  if (registered.length) await chrome.scripting.updateContentScripts([script]);
  else await chrome.scripting.registerContentScripts([script]);
  const [tab]=await chrome.tabs.query({active:true,lastFocusedWindow:true,windowType:'normal'});
  if (tab) await attachReader(tab).catch(()=>{});
}

// Registration covers future loads. Reconnect already-open readers only when used.
// Pin injection to the checked document so a navigation cannot change the target.
async function attachReader(tab) {
  if (!tab.active || tab.incognito || tab.discarded || tab.pendingUrl || tab.status!=='complete' || !tab.url) return;
  if (!await canReadUrl(await get('settings','preferences'),tab.url)) return;
  const frame=await chrome.webNavigation.getFrame({tabId:tab.id,frameId:0});
  if (!frame?.documentId || frame.url!==tab.url) return;
  const {documentId}=frame;
  if (await chrome.tabs.sendMessage(tab.id,{type:'reader-ping'},{documentId}).catch(()=>false)) return;
  await chrome.scripting.executeScript({target:{tabId:tab.id,documentIds:[documentId]},files:['reader.js']});
}
chrome.tabs.onActivated.addListener(({tabId})=>void chrome.tabs.get(tabId).then(attachReader).catch(()=>{}));

async function aliasContext(id) {
  const {account} = await linkedStatus();
  const owner = account ? accountKey(account) : null;
  const [entry,config] = await Promise.all([get('entries',id),get('settings','preferences')]);
  if (!entry || !visibleToAccount(entry,owner)) throw new Error('This title belongs to a different account.');
  return {entry,account,owner,sources:privateAliasSources(entry,config,owner)};
}

async function readingSearchSelection({id,url,alias}) {
  const {entry,account,owner,sources} = await aliasContext(id);
  if (!account || entry.kind !== 'reading') throw new Error('Choose a reading title and link your OmniList account first.');
  if (alias !== undefined || url !== undefined) {
    const source = sources.find(item => item.url === url);
    await loadPrivateAliasCache();
    if (!source || !await chrome.permissions.contains({origins:[source.origin+'/*']}) ||
        !privateAliasCache(owner,source,entry.title)?.aliases.includes(alias)) {
      throw new Error("Check this title's alternate names on its source again.");
    }
  }
  const connection = await linkedAccount();
  if (accountKey(connection) !== owner) throw new Error('The linked account changed.');
  return {connection,title:alias ?? entry.title};
}

async function scheduleReadingJob(job,owner,drain) {
  clearTimeout(readingTimer);
  readingTimer=undefined;
  const alarm=readingAlarmName(owner);
  if (!job || job.saved || job.finished || job.paused) {
    await chrome.alarms.clear(alarm);
    return job;
  }
  const due=Date.parse(job.retryAt)||0;
  await chrome.alarms.create(alarm,{when:Math.max(Date.now()+30000,due)});
  // Yield between checks so panel requests and account changes can use the queue.
  // The alarm remains scheduled if the worker loses this short timer.
  const adaptive=job.scan?.adaptive;
  const selectedManifest=Boolean(job.archiveId);
  const nextAt=due||(adaptive||selectedManifest?Date.now():0);
  const withinDrain=drain?.remaining>0 && job.scan && !job.scan.stopped &&
    job.scan.completed<job.scan.total && nextAt<=drain.deadline;
  const delay=readerWakeDelay(nextAt,Date.now(),{adaptive,selectedManifest,withinDrain});
  if (delay!==undefined) {
    const timer=setTimeout(()=>void accountOperation(()=>{
      if (readingTimer===timer && (adaptive||selectedManifest||Date.now()<=drain.deadline)) {
        return tickReadingJob(owner,adaptive||selectedManifest?undefined:drain);
      }
    }).catch(()=>{}),delay);
    readingTimer=timer;
  }
  return job;
}

async function restoreReadingAlarm() {
  const {account}=await linkedStatus();
  if (!account) return;
  const owner=accountKey(account);
  const job=await readReadingJob(account);
  if (job&&!job.saved&&!job.finished&&!job.paused&&!await chrome.alarms.get(readingAlarmName(owner))) await scheduleReadingJob(job,owner);
}

async function localAccount(owner) {
  const {account}=await linkedStatus();
  if (!account||owner&&accountKey(account)!==owner) throw new Error('The linked account changed.');
  return account;
}
async function readingBatchAccount(owner) {
  if (owner) await localAccount(owner);
  const account=await linkedAccount();
  if (owner && accountKey(account)!==owner) throw new Error('The linked account changed.');
  return account;
}

async function tickReadingJob(owner,drain) {
  const account=await readingBatchAccount(owner);
  owner=accountKey(account);
  const dispatch=(request,settle)=>void request().then(result=>accountOperation(async()=>{
    const {account:current}=await linkedStatus();
    if (!current||accountKey(current)!==owner) return;
    const updated=await settle(result);
    if (updated) await scheduleReadingJob(updated,owner);
  })).catch(()=>{});
  const before=await readReadingJob(account);
  const job=await scheduleReadingJob(await (!before?.incremental&&before?.receipt?.state==='complete' ?
    confirmReadingJob(account) : advanceReadingJob(account,dispatch)),owner,drain&&{
      remaining:drain.remaining-1,deadline:drain.deadline,
    });
  if (!before?.saved && job?.saved) accountChanged();
  return job;
}

async function scheduleGameJob(job,owner) {
  if (!owner) return job;
  const name=gameAlarmPrefix+owner;
  clearTimeout(gameTimer);
  if (!job||job.done||job.paused) await chrome.alarms.clear(name);
  else {
    const delay=Math.max(100,(job.retryAt??0)-Date.now());
    await chrome.alarms.create(name,{delayInMinutes:Math.max(.5,delay/60000)});
    if (delay<30000) gameTimer=setTimeout(()=>void accountOperation(()=>tickGameJob(owner)).catch(()=>{}),delay);
  }
  return job;
}

async function tickGameJob(owner) {
  const account=await readingBatchAccount(owner);
  return scheduleGameJob(await advanceGameJob(account),owner);
}

async function restoreGameJob() {
  const {account}=await linkedStatus();
  if (account) {
    const owner=accountKey(account);
    await scheduleGameJob(await gameJobStatus(account),owner);
    await scheduleInterests(await interestStatus(owner),owner);
  }
}

async function scheduleInterests(job,owner) {
  const alarm=interestAlarmPrefix+owner;
  clearTimeout(interestTimer);
  if (!job||job.done||job.paused) {
    if (job) await chrome.alarms.clear(alarm);
  } else {
    const delay=Math.max(100,(job.retryAt??0)-Date.now());
    await chrome.alarms.create(alarm,{when:Date.now()+Math.max(30000,delay)});
    if (delay<30000) interestTimer=setTimeout(()=>void accountOperation(()=>tickInterests(owner)).catch(()=>{}),delay);
  }
  return job;
}

async function tickInterests(owner) {
  await localAccount(owner);
  let account;
  try { account=await readingBatchAccount(owner); }
  catch (error) { return scheduleInterests(await retryInterestsLater(owner,error),owner); }
  return scheduleInterests(await advanceInterests(account),owner);
}

async function scheduleManifest(account,manifest) {
  if (!manifest) return manifest;
  const owner=accountKey(account);
  const alarm=manifestAlarmPrefix+owner;
  clearTimeout(manifestTimer);
  if (manifest.pendingSetup&&!manifest.paused) {
    const at=Math.max(manifest.retryAt||0,Date.now()+1000);
    await chrome.alarms.create(alarm,{when:Math.max(Date.now()+30000,at)});
    if (at-Date.now()<30000) manifestTimer=setTimeout(()=>void accountOperation(()=>restoreManifest(owner)).catch(()=>{}),at-Date.now());
  } else await chrome.alarms.clear(alarm);
  if (manifest.reading) await scheduleReadingJob(manifest.reading,owner);
  if (manifest.games) await scheduleGameJob(manifest.games,owner);
  return manifest;
}

async function restoreManifest(owner) {
  const {account}=await linkedStatus();
  if (!account||owner&&owner!==accountKey(account)) return;
  const manifest=await manifestStatus(account);
  if (manifest?.pendingSetup&&!manifest.paused) await scheduleManifest(account,await resumeManifest(account));
}

async function inboxAccount(owner) {
  if (!owner) throw new Error('Sign in to OmniList before checking these tabs.');
  return readingBatchAccount(owner);
}

async function scheduleInbox(owner, plan) {
  const name=inboxAlarmPrefix+owner;
  clearTimeout(inboxTimer);
  if (plan?.phase==='pending' && Number.isFinite(plan.retryAt)) {
    const delay=Math.max(plan.retryAt-Date.now(),1000);
    await chrome.alarms.create(name,{delayInMinutes:Math.max(.5,delay/60000)});
    // Match the provider's shorter retry intervals while the worker is awake.
    // The alarm covers suspension, and resumeInbox rechecks the saved due time.
    if (delay<30000) inboxTimer=setTimeout(()=>void accountOperation(()=>restoreInbox(owner)).catch(()=>{}),delay);
  } else await chrome.alarms.clear(name);
  return plan;
}

// Only an explicitly approved plan can have deferred lookups. Alarms can
// refresh the preview, never authorize or perform a tab closure.
async function restoreInbox(expectedOwner) {
  const {account}=await linkedStatus();
  if (!account) return;
  const owner=accountKey(account);
  if (expectedOwner && owner!==expectedOwner) return;
  try {
    const plan=await scheduleInbox(owner,await resumeInbox(await inboxAccount(owner)));
    if (expectedOwner && plan) void chrome.runtime.sendMessage({type:'inbox-preview-changed',owner}).catch(()=>{});
    return plan;
  } catch (error) {
    if (expectedOwner) await chrome.alarms.create(inboxAlarmPrefix+owner,{when:Date.now()+60000});
    throw error;
  }
}

async function readingPanel(owner,review) {
  const {account}=await linkedStatus();
  if ((account?accountKey(account):null)!==owner) throw Error('The linked account changed. Refresh this view.');
  let cache,rows,error,retryable,editionBatches;
  if (owner) {
    try {
      const current=await readingBatchAccount(owner);
      ({cache,rows}=await refreshLinkedReading(current));
      if (review&&rows.some(row=>row.sources.some(source=>source.batchId))) {
        const errors=[];
        const choices=await readEditionDecisions(current,errors);
        editionBatches=new Map(choices.map(({review})=>[review.sourceKey,review.batchId]));
        if (errors.length) error=errors.join(' · ');
      }
    } catch (failure) {
      const temporary=temporaryShelfFailure(failure);
      retryable=temporary && !failure.retryAfter;
      error=temporary?'Reading list unavailable. Couldn’t reach OmniList.':failure.message;
      cache??=await cachedLinkedReading(owner);
    }
    await localAccount(owner);
  }
  return review?{...await readingReview(owner,cache,rows,editionBatches),
    plan:owner&&await currentReadingPlan(owner,rows,editionBatches??new Map()),error}:
    {works:cache?.works,checkedAt:cache?.checkedAt,accountList:cache?.accountList,legacyLinks:cache?.legacyLinks,error,retryable};
}

async function gameRecovery(account,id) {
  return readInboxRecovery(account,id,await get('archives',id));
}

import {reviewOpenReaders,closeSavedChapters} from './core/reading-tabs.js';

const uiHandlers = {
  'reading-tabs-review': ({owner})=>accountOperation(async()=>reviewOpenReaders(await readingBatchAccount(owner))),
  'reading-tabs-close': ({owner,selection})=>accountOperation(async()=>closeSavedChapters(await readingBatchAccount(owner),selection)),
  'f95-assist-status': assistanceStatus,
  'f95-assist-stop': disableAssistance,
  'reading-match-preview': ({owner,includeEarlier,lookupMangaK})=>accountOperation(async()=>
    previewReadingMatches(await readingBatchAccount(owner),{includeEarlier:includeEarlier===true,lookupMangaK:lookupMangaK===true})),
  'reading-match-current': ({owner})=>accountOperation(async()=>{
    await localAccount(owner);
    return currentReadingPlan(owner);
  }),
  'reading-match-save': ({owner,...request})=>accountOperation(async()=>
    advanceReadingMatches(await readingBatchAccount(owner),request)),
  'reading-close-preview': ({owner,token})=>accountOperation(async()=>
    previewVerifiedReading(await readingBatchAccount(owner),token)),
  'reading-close-confirm': ({owner,...request})=>accountOperation(async()=>
    closeVerifiedReading(await readingBatchAccount(owner),request)),
  'linked-reading-owner': async()=>{
    const account=await linkedIdentity();
    return account?accountKey(account):null;
  },
  'linked-reading': ({owner})=>accountOperation(()=>readingPanel(owner,false)),
  'reading-review-list': ({owner})=>accountOperation(()=>readingPanel(owner,true)),
  'reading-retry-edit': ({owner,entryId,sourceKey})=>accountOperation(async()=>{
    const account=await readingBatchAccount(owner);
    if (!owner||owner!==accountKey(account)) throw new Error('Check the connected account first.');
    const entry=await get('entries',entryId);
    if (entry?.kind!=='reading'||!visibleToAccount(entry,owner)) throw Error('This reading entry is unavailable.');
    if (sourceKey) {
      const source=await get('settings','reading-batch|'+owner+'|source|'+sourceKey);
      if (!source?.entryIds?.includes(entryId)) throw Error('This saved source has changed. Refresh the review.');
      return syncSavedReadingProgress(account,sourceKey);
    }
    const outcome=await syncOne(entryId,account);
    if (!outcome) return [];
    if (outcome.status==='done') await pullAccount(account);
    return [outcome.error??outcome.status];
  }),
  'linked-reading-history': ({owner,mediaId,trackingId})=>accountOperation(async()=>
    linkedHistory(await readingBatchAccount(owner),mediaId,trackingId)),
  'reading-favorite': ({owner,...fields})=>accountOperation(async()=>
    setReadingFavorite(await readingBatchAccount(owner),fields)),
  'linked-reading-open': ({owner,mediaId,position})=>accountOperation(async()=>{
    const account=await localAccount(owner);
    return openLinkedReading(accountKey(account),mediaId,position);
  }),
  'reading-decisions': ({owner})=>accountOperation(async()=>readDecisions(await readingBatchAccount(owner))),
  'reading-issues': ({owner})=>accountOperation(async()=>readReadingIssues(await readingBatchAccount(owner))),
  'reading-decide': ({owner,...fields})=>accountOperation(async()=>{
    const result=await decideReading(await readingBatchAccount(owner),fields);
    if (fields.key?.startsWith('edition|')&&!['defer','return'].includes(fields.choice)) {
      await resolvedAutomaticChoice(owner,fields.review?.sourceKey);
      automaticChanged(owner);
    }
    return result;
  }),
  'inbox-recovery-list': ({owner})=>accountOperation(async()=>{
    if (!owner) return [];
    const account=await localAccount(owner);
    const keys=await chrome.storage.local.getKeys();
    const ids=new Set(keys.filter(key=>key.startsWith('gameRecovery|')).map(key=>key.slice('gameRecovery|'.length)));
    for (const record of await all('archives')) if (record.gameInbox&&record.account?.key===owner) ids.add(record.id);
    const copies=[];
    for (const id of ids) {
      const archive=await gameRecovery(account,id).catch(()=>null);
      if (archive?.tabs.length) copies.push({id,archive,account:{key:owner},gameInbox:true,recoveryVerifiedAt:archive.capturedAt});
    }
    return copies;
  }),
  'inbox-scan': ({owner,scope,scanId})=>accountOperation(async()=>{
    const account=await inboxAccount(owner);
    const saved=await scheduleInbox(owner,await resumeInbox(account));
    if (saved) return {saved};
    const result=await scanInbox(account,scope,progress=>{
      void chrome.runtime.sendMessage({type:'inbox-progress',owner,scanId,...progress}).catch(()=>{});
    });
    return {result};
  }),
  'inbox-plan': ({owner,scope,actions,selection})=>accountOperation(async()=>
    planInbox(await inboxAccount(owner),scope,actions,selection)),
  'inbox-apply': ({owner,token})=>accountOperation(async()=>
    scheduleInbox(owner,await applyInbox(await inboxAccount(owner),token))),
  'inbox-resume': ({owner})=>accountOperation(async()=>
    scheduleInbox(owner,await resumeInbox(await inboxAccount(owner)))),
  'inbox-discard': ({owner,token})=>accountOperation(async()=>{
    await discardInbox(await inboxAccount(owner),token);
    await scheduleInbox(owner,null);
  }),
  'inbox-close': ({owner,token,selectedTabIds})=>accountOperation(async()=>
    closeInbox(await inboxAccount(owner),token,selectedTabIds)),
  'reading-links-refresh': ({owner})=>accountOperation(async()=>refreshReadingLinks(await readingBatchAccount(owner))),
  'reading-links-save': ({owner,input})=>accountOperation(async()=>saveReadingLink(await readingBatchAccount(owner),input)),
  'interest-refresh': ({owner})=>accountOperation(async()=>refreshInterestPages(await readingBatchAccount(owner))),
  'interest-start': ({owner,selection,notes,held,file})=>accountOperation(async()=>{
    const {account}=await linkedStatus();
    if (!account||accountKey(account)!==owner) throw new Error('The linked account changed.');
    return scheduleInterests(await beginInterests(owner,selection,notes,held,file),owner);
  }),
  'interest-status': ({owner})=>accountOperation(async()=>{
    const {account}=await linkedStatus();
    if (!account||accountKey(account)!==owner) throw new Error('The linked account changed.');
    return interestStatus(owner);
  }),
  'interest-stop': ({owner,archiveId})=>accountOperation(async()=>{
    await localAccount(owner);
    return scheduleInterests(await stopInterests(owner,archiveId),owner);
  }),
  'manifest-start': ({owner,...selection})=>accountOperation(async()=>{
    // Refreshing an expired bearer can take a full dyno wake cycle. Freeze first.
    const {account}=await linkedStatus();
    if (!account||accountKey(account)!==owner) throw new Error('The linked account changed.');
    return scheduleManifest(account,await beginManifest(account,selection));
  }),
  'manifest-status': ({owner})=>accountOperation(async()=>manifestStatus(await localAccount(owner))),
  'manifest-receipt': ({owner})=>accountOperation(async()=>manifestReceipt(await readingBatchAccount(owner))),
  'manifest-retry': ({owner,archiveId})=>accountOperation(async()=>{
    const account=await readingBatchAccount(owner);
    return scheduleManifest(account,await retryManifest(account,archiveId));
  }),
  'manifest-pause': ({owner})=>accountOperation(async()=>{
    const account=await readingBatchAccount(owner);
    return scheduleManifest(account,await pauseManifest(account));
  }),
  'game-enrollment-start': ({archiveId,owner})=>accountOperation(async()=>{
    const account=await readingBatchAccount(owner);
    return scheduleGameJob(await beginGameJob(account,archiveId),accountKey(account));
  }),
  'game-enrollment-status': ({owner})=>accountOperation(async()=>gameJobStatus(await localAccount(owner))),
  'game-enrollment-pause': ({owner})=>accountOperation(async()=>{
    const account=await readingBatchAccount(owner);
    return scheduleGameJob(await pauseGameJob(account),accountKey(account));
  }),
  'reading-batch-status': ({owner}) => accountOperation(async () => readReadingJob(await localAccount(owner))),
  'reading-batch-start': ({allowProviders,migrateMangaK,owner}) => accountOperation(async () => {
    const account=await readingBatchAccount(owner);
    return scheduleReadingJob(await beginReadingJob(account,allowProviders,migrateMangaK===true),accountKey(account));
  }),
  'reading-batch-next': ({owner}) => accountOperation(()=>tickReadingJob(owner)),
  'reading-migration-choices': ({id,owner}) => accountOperation(async () =>
    readingMigrationChoices(await readingBatchAccount(owner),id)),
  'reading-position-review': ({id,owner,sourceKey,review})=>accountOperation(async()=>{
    const account=await readingBatchAccount(owner);
    const choice=await reviewSavedReadingConflict(account,id,sourceKey,review);
    if (choice.retained) {
      await pullAccount(account).catch(()=>false);
      accountChanged();
    }
    return choice;
  }),
  'reading-migration-resume': ({id,url,owner}) => accountOperation(async ()=>{
    const account=await readingBatchAccount(owner);
    if (!await queueSavedReadingChoice(accountKey(account),id,url)) {
      throw new Error('The current position is already saved or needs review before it can be changed.');
    }
    const outcomes=await syncSavedReadingProgress(account);
    await pullAccount(account).catch(()=>false);
    return outcomes;
  }),
  'reading-batch-page': ({offset,owner,batchId}) => accountOperation(async () => readingReviewPage(await readingBatchAccount(owner),offset,batchId)),
  'reading-batch-source': ({batchId,sourceKey,owner}) => accountOperation(async () =>
    readingReviewSource(await readingBatchAccount(owner),batchId,sourceKey)),
  'reading-choice-defer': ({owner,sourceKey,deferred})=>accountOperation(async()=>{
    const account=await localAccount(owner);
    await deferReadingChoice(accountKey(account),sourceKey,deferred);
    return true;
  }),
  'reading-batch-approve': ({owner,requests})=>accountOperation(async()=>{
    const account=await readingBatchAccount(owner);
    const result=await approveReadingGroup(account,requests);
    await pullAccount(account).catch(()=>{});
    accountChanged();
    await scheduleReadingJob(result.job,accountKey(account));
    return result;
  }),
  'reading-batch-review': ({batchId,sourceKey,choiceId,owner,revisions}) => accountOperation(async () => {
    const account=await readingBatchAccount(owner);
    const job=await reviewReadingJob(account,batchId,sourceKey,choiceId,revisions);
    await pullAccount(account).catch(()=>{});
    accountChanged();
    return scheduleReadingJob(job,accountKey(account));
  }),
  'reading-provider-candidates': fields => accountOperation(async () => {
    const {connection,title} = await readingSearchSelection(fields);
    return searchReadingProviders(connection,title);
  }),
  'private-alias-sources': ({id}) => accountOperation(async () => {
    const {sources} = await aliasContext(id);
    return sources.map(({origin,url,mapped}) => ({origin,url,...(mapped && {mapped:true})}));
  }),
  'private-alias-check': ({id,url}) => accountOperation(async () => {
    const {entry,owner,sources} = await aliasContext(id);
    const source = sources.find(item => item.url === url);
    if (!source) throw new Error('This saved private source is no longer eligible.');
    const found=await checkPrivateAliases(source,entry.title,owner);
    if (found.metadata) await transaction(['entries'],'readwrite',async table=>{
      const entries=table('entries'), latest=await entries.get(id);
      if (!latest || !visibleToAccount(latest,owner) || latest.title!==entry.title) return;
      const {title,kind,authors,artists}=found.metadata;
      await entries.put({...latest,readingMetadata:{origin:source.origin,series:source.slug,title,kind,aliases:found.aliases,
        creators:[...authors.map(name=>({name,role:'writer'})),...artists.map(name=>({name,role:'artist'}))]}});
    });
    return found;
  }),
  'private-alias-candidates': ({id,url,alias}) => accountOperation(async () => {
    const {entry,account,owner,sources} = await aliasContext(id);
    const source = sources.find(item => item.url === url);
    await loadPrivateAliasCache();
    if (!account || !source || !await chrome.permissions.contains({origins:[source.origin+'/*']}) ||
        !privateAliasCache(owner,source,entry.title)?.aliases.includes(alias)) {
      throw new Error('Check this title’s alternate names on its source again.');
    }
    const connection = await linkedAccount();
    if (accountKey(connection) !== owner) throw new Error('The linked account changed.');
    return searchReadingAlias(connection,alias);
  }),
  'reading-candidate-review': ({id,url}) => accountOperation(async () => {
    const {entry,account,owner,sources} = await aliasContext(id);
    if (!account || entry.kind !== 'reading') throw new Error('Choose a reading title and link your OmniList account first.');
    let aliases = entry.aliases ?? [];
    if (url !== undefined) {
      const source = sources.find(item => item.url === url);
      await loadPrivateAliasCache();
      const checked = source && await chrome.permissions.contains({origins:[source.origin+'/*']}) && privateAliasCache(owner,source,entry.title);
      if (!checked) throw new Error("Check this title's alternate names on its source again.");
      aliases = [...checked.aliases,...aliases];
    }
    async function currentConnection() {
      const connection = await linkedAccount();
      if (accountKey(connection) !== owner) throw new Error('The linked account changed.');
      return connection;
    }
    const review = await reviewReadingLookup({title:entry.title,aliases,
      lookupRetained:async () => {
        const connection = await currentConnection();
        try { return await matchReadingSource(entry,connection); }
        catch { return {outcome:'access_failed',matches:[]}; }
      },
      lookupLocal:async title => searchReadingAlias(await currentConnection(),title)});
    await currentConnection();
    return review;
  }),
  'linked-status': () => accountOperation(linkedStatus),
  'website-check': checkWebsite,
  'device-start': () => accountOperation(async () => {
    const pending = await beginLink();
    await scheduleLink(pending);
    linkChanged();
    try { await openLinkPage(); return {opened:true}; }
    catch { return {opened:false}; }
  }),
  'device-open': () => accountOperation(openLinkPage),
  'device-poll': () => accountOperation(pollLink),
  'device-cancel': () => accountOperation(async () => {
    if (!(await linkedStatus()).pending) return;
    await cancelLink();
    await scheduleLink(null);
    await storeLinkResult({state:'canceled'});
    linkChanged();
  }),
  'device-disconnect': () => accountOperation(async () => {
    const {account} = await linkedStatus();
    await forgetAssistance();
    try { await disconnectLink(); } finally {
      if (account) await forgetReadingScope(account);
      await scheduleLink(null);
      clearTimeout(scanTimer);
      queuedScan=null;
      await nextAutomatic(null,null);
      await chrome.storage.session.remove(['websiteStartupRead','initialAutomatic','cleanupPreview']);
      accountChanged();
    }
  }),
  'account-compare-games': ({keys}) => accountOperation(async () => {
    const account = await linkedAccount();
    return {owner:accountKey(account),matches:await compareAccountGames(account,keys)};
  }),
  'account-save-games': ({owner,selections}) => accountOperation(async () => {
    const account = await linkedAccount();
    if (accountKey(account) !== owner) throw new Error('The linked account changed. Compare again before saving.');
    return saveAccountGames(account,selections);
  }),
  'account-read-library': () => accountOperation(accountLibrary),
  'account-scope-check': () => accountOperation(checkReadingScope),
  'reading-import-results': async ({owner,importId,after})=>{
    const account=await readingBatchAccount(owner);
    if (!/^[a-f0-9-]{36}$/.test(importId)||!Number.isSafeInteger(after)||after<0) throw Error('Invalid reading import.');
    const page=await readingBatchRequest(account,'/imports/'+importId+'?after='+after);
    if (page.ownerId!==account.userId||page.importId!==importId) throw Error('Account changed.');
    return page;
  },
  'automatic-status': ({owner})=>accountOperation(async()=>{
    await localAccount(owner);
    return automaticStatus(owner);
  }),
  'automatic-start': ({owner,enabled})=>accountOperation(()=>requestAutomatic(owner,enabled)),
  'account-resume-profile': () => accountOperation(resumeProfileAccount),
  'account-refresh-library': () => accountOperation(async () => {
    if (!await refreshSignedInLibrary()) throw new Error('Sign in or refresh again to finish loading your account library.');
    return accountLibrary(false);
  }),
  'edit-local-entry': ({id,changes,force}) => accountOperation(async () => {
    const {account} = await linkedStatus();
    const entry = await get('entries',id);
    if (!entry || !visibleToAccount(entry,account ? accountKey(account) : null)) {
      throw new Error('This title belongs to a different account.');
    }
    await editEntry(id,changes,force === true);
    await rescheduleFeeds();
  }),
  'account-match': ({id}) => accountOperation(async () => {
    const account = await linkedAccount(), entry = await get('entries',id);
    if (!entry || !visibleToAccount(entry,accountKey(account))) throw new Error('This title belongs to a different account.');
    return matchRemote(entry,account);
  }),
  'account-list': () => accountOperation(async () => (await listRemote(await linkedAccount()))
    .filter(item => !item.value.privateReading && !item.value.privateReadingManaged)
    .map(item => ({id:item.id,title:item.value.media.title,kind:item.value.media.kind}))),
  'account-link-title': ({id,remoteId}) => accountOperation(async () => {
    const account = await linkedAccount();
    await linkRemote(id,account,(await listRemote(account)).find(item => item.id === remoteId));
  }),
  'account-queue-title': ({id,mediaId}) => accountOperation(async () => {
    const account = await linkedAccount(), entry = await get('entries',id);
    if (!entry || !visibleToAccount(entry,accountKey(account))) throw new Error('This title belongs to a different account.');
    if (entry.kind === 'reading') {
      const result = serialCatalogMatches(await matchReadingSource(entry,account));
      if (result.outcome !== 'exact' || result.matches.length !== 1 || result.matches[0].id !== mediaId) {
        throw new Error('The selected reading edition is no longer an exact source match. Review it again.');
      }
    }
    await queueAccountTitle(id,account,mediaId);
  }),
  'private-reading-manage': () => accountOperation(async () => manageReadingPermission(await linkedAccount())),
  'private-reading-backup': () => accountOperation(async () => {
    const {account} = await linkedStatus();
    return backupPrivateReading(account ? accountKey(account) : null);
  }),
  'private-reading-restore': ({backup,preview}) => accountOperation(async () => {
    const {account} = await linkedStatus();
    return restorePrivateReading(backup,account ? accountKey(account) : null,{preview:preview===true});
  }),
  'private-reading-inspect': ({id}) => accountOperation(async () => inspectPrivateReading(await linkedAccount(),id)),
  'private-reading-source-observations': ({id}) => accountOperation(async () => observePrivateSource(await linkedAccount(),id)),
  'reading-resume-open': ({id,owner,alternate,offerRecovery}) => accountOperation(async () => {
    const account = await linkedAccount();
    if (accountKey(account) !== owner) throw new Error('The linked account changed.');
    return openExactReadingResume(account,id,{alternate:alternate === true,offerRecovery:offerRecovery === true});
  }),
  'reading-resume-options': ({id,owner}) => accountOperation(async () => {
    const account = await linkedAccount();
    if (accountKey(account) !== owner) throw new Error('The linked account changed.');
    return inspectExactReadingResume(account,id);
  }),
  'reading-history-page': ({owner,id,sourceKey,after})=>accountOperation(async()=>{
    const account=await linkedAccount();
    if (accountKey(account)!==owner) throw new Error('The linked account changed.');
    const page=await readReadingObservations(account,id,sourceKey,after);
    if (page.trackingId!==id||page.sourceKey!==sourceKey||!Array.isArray(page.observations)||
        page.next&&page.next===after) throw new Error('Invalid account reading history.');
    return page;
  }),
  'reading-inventory-read': ({id,mediaId,owner}) => accountOperation(async () => {
    const account = await linkedAccount();
    if (accountKey(account) !== owner) throw new Error('The linked account changed.');
    const revised=(await readSavedWorkCapabilities(account))?.readingBatch===true;
    const page=await readReadingInventory(account,id,revised?1:undefined);
    if (revised&&(page?.binding?.trackingId!==id||mediaId&&page.binding.mediaId!==mediaId)) {
      throw new Error('This account entry changed. Refresh the account library first.');
    }
    return page;
  }),
  'reading-enrichment-supported': () => accountOperation(async () => supportsReadingEnrichment(await linkedAccount())),
  'reading-enrichment-queue': ({owner}) => accountOperation(async () => {
    const account = await linkedAccount();
    if (accountKey(account) !== owner || new URL(account.origin).hostname !== '127.0.0.1') throw new Error('The local linked account changed.');
    return readingEnrichmentQueue(account);
  }),
  'inventory-save-review': ({id}) => accountOperation(async () => prepareInventorySave(await linkedAccount(),id)),
  'inventory-save-confirm': ({id,review}) => accountOperation(async () => {
    const account = await linkedAccount();
    const result = await confirmInventorySave(account,id,review);
    const libraryReady = await pullAccount(account).catch(() => false);
    return {...result,libraryReady};
  }),
  'reading-enrichment': ({id,owner,payload,key}) => accountOperation(async () => {
    const account = await linkedAccount();
    if (accountKey(account) !== owner) throw new Error('The linked account changed.');
    const result = await readingEnrichment(account,id,payload,key).catch(error => {
      if (!payload && error.status === 404) return {state:'unavailable'};
      throw error;
    });
    if (payload?.action === 'accept') await pullAccount(account).catch(() => false);
    return result;
  }),
  'reading-save-supported': () => accountOperation(async () => supportsReviewedReading(await linkedAccount())),
  'reading-save-review': ({id,selection}) => accountOperation(async () => prepareReviewedReadingSave(await linkedAccount(),id,selection)),
  'reading-save-confirm': ({id,review}) => accountOperation(async () => {
    const account = await linkedAccount();
    const result = await confirmReviewedReadingSave(account,id,review);
    const libraryReady = await pullAccount(account).catch(() => false);
    return {...result,libraryReady};
  }),
  'reading-resume-review': ({id}) => accountOperation(async () => reviewExactReadingResume(await linkedAccount(),id)),
  'reading-resume-confirm': ({id,review}) => accountOperation(async () => confirmExactReadingResume(await linkedAccount(),id,review)),
  'private-reading-source-open': ({id}) => accountOperation(async () => openSavedPrivateSource(await linkedAccount(),id)),
  'private-reading-progress-options': ({id}) => accountOperation(async () => privateProgressOptions(await linkedAccount(),id)),
  'private-reading-candidates': ({id}) => accountOperation(async () => privateReadingCandidates(await linkedAccount(),id)),
  'private-reading-review': fields => accountOperation(async () => preparePrivateReading(await linkedAccount(),fields)),
  'private-reading-confirm': ({id,key}) => accountOperation(async () => {
    const account = await linkedAccount();
    const result = await confirmPrivateReading(account,id,key);
    const libraryReady = await pullAccount(account).catch(() => false);
    accountChanged();
    return {...result,libraryReady};
  }),
  'account-queue-collection': ({id}) => accountOperation(async () => {await queueCollection(id,await linkedAccount());}),
  'account-resolve': ({id,choice,collection}) => accountOperation(async () => {
    if (!['local','remote'].includes(choice)) throw new Error('Select a conflict resolution.');
    await (collection ? resolveCollectionConflict : resolveConflict)(id,choice,await linkedAccount());
  }),
  inspect: inspectBrowser,
  capture: async options=>{
    const {account}=await linkedStatus();
    return captureBrowser(options,account?accountKey(account):null);
  },
  'backlog-groups': ({windowId}) => backlogGroups(windowId),
  'backlog-capture': captureBacklog,
  'reading-recovery-list': ({owner})=>accountOperation(async()=>{
    if (!owner) return [];
    await localAccount(owner);
    return listReadingRecovery(owner);
  }),
  restore: ({id,owner,inbox,reading}) => accountOperation(async()=>{
    if (inbox) return restoreArchive(await gameRecovery(await localAccount(owner),id));
    if (reading) {
      if (!owner) throw Error('Verify the connected account before restoring reading tabs.');
      await localAccount(owner);
      return restoreArchive(await restoreReadingRecovery(owner,id));
    }
    const record = await get('archives',id);
    if (record?.readingRecovery) throw Error('Select the verified reading recovery copy.');
    const {account}=await linkedStatus();
    if (!record?.verifiedAt||!visibleToAccount(record,account?accountKey(account):null)) throw new Error('Verify the session JSON for the current account before restoring it.');
    if (await digest(record.archive) !== record.checksum) throw new Error('Archive verification failed.');
    return restoreArchive(record.archive);
  }),
  'cleanup-preview': ({id,scope})=>accountOperation(async()=>{
    if (scope.action!=='saved-reading') throw new Error('Use F95 Tabs for a fresh game preview.');
    return cleanupPreview(id,scope,accountCleanupContext(await linkedAccount()));
  }),
  'cleanup-close': ({token,selectedPending,selectedTabs})=>accountOperation(async()=>{
    const {cleanupPreview}=await chrome.storage.session.get('cleanupPreview');
    const action=cleanupPreview?.scope.action;
    if (action!=='saved-reading') throw new Error('Use F95 Tabs for a fresh game preview.');
    return closePreview(token,action,accountCleanupContext(await linkedAccount()),selectedPending,selectedTabs);
  }),
  'cleanup-protection-save': ({rules}) => serialized(() => saveCleanupProtection(rules)),
  'release-feed':manageFeed,
  'game-review-state': ({id,state}) => accountOperation(async () => {
    const {account} = await linkedStatus();
    await setGameState(id,state,account ? accountKey(account) : null);
    await rescheduleFeeds();
  }),
  'reader-refresh': async () => {
    const result=await serialized(configureReaders);
    await changedReader();
    return result;
  },
  'reader-scan-official': scanOpenReaders,
  'sync-progress': ({owner}) => accountOperation(async () => {
    const account = await readingBatchAccount(owner);
    const outcomes = await syncSavedReadingProgress(account);
    for (const job of (await all('outbox')).filter(job => job.accountKey === accountKey(account) &&
      job.status !== 'conflict' && (job.nextAt ?? 0) <= Date.now()).slice(0, 10)) {
      const result = await syncOne(job.id, account);
      if (result) outcomes.push(result.status);
    }
    await pullAccount(account);
    return outcomes;
  }),
};

async function readFromTab(message, sender) {
  if (!sender.tab || sender.frameId !== 0 || sender.tab.incognito) return null;
  const url = new URL(message.url);
  if (sender.origin !== url.origin) return null;
  const config = await get('settings', 'preferences');
  if (!await canReadUrl(config, message.url)) return null;
  const live = await chrome.tabs.get(sender.tab.id).catch(() => null);
  if (!live?.active || live.url !== message.url || live.pendingUrl || !(await chrome.windows.get(live.windowId)).focused) return null;
  if (message.type === 'reading') return accountOperation(async () => {
    const {account} = await linkedStatus();
    const owner=account ? accountKey(account) : null;
    const bound=owner&&await queueSavedReadingVisit(owner,message);
    const result=await recordReading(message,owner,{syncAccount:!bound});
    if (message.completed) void rescheduleFeeds().catch(()=>{});
    return result;
  });
  return accountOperation(async () => {
    const {account} = await linkedStatus();
    const rules=privateRulesForAccount(config,account ? accountKey(account) : null);
    const metadata = describe(message.url,null,rules,{allowAliases:false}) ?? parseReadingPosition(message.url,rules)?.parsed;
    if (!metadata || metadata.kind !== 'reading') return null;
    const {chapter, rule} = metadata;
    return {chapter,titleSelector:rule?.titleSelector,chapterSelector:rule?.chapterSelector,
      endSelector:rule?.endSelector,trackPosition:rule?.trackPosition,automaticCompletion:rule?.automaticCompletion};
  });
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  const isReader = ['reader-config', 'reading'].includes(message?.type);
  const isUi = sender.id === chrome.runtime.id && sender.url?.startsWith(chrome.runtime.getURL('/'));
  const handler = isReader ? readFromTab : isUi && Object.hasOwn(uiHandlers, message?.type) ? uiHandlers[message.type] : null;
  if (!handler) return false;
  Promise.resolve().then(() => handler(message, sender)).then(
    value => reply({ok: true, value}),
    error => reply({ok: false, error: error.message}),
  );
  return true;
});

function notifyNavigation({tabId, frameId, url}) {
  if (frameId !== 0) return;
  void noteCleanupNavigation({tabId,frameId}).catch(()=>{});
  void chrome.tabs.get(tabId).then(tab=>{
    if (!tab.incognito&&!tab.pendingUrl&&tab.url===url) return changedReader(url);
  }).catch(()=>{});
  void get('settings','preferences').then(async config => {
    if (await canReadUrl(config,url)) await chrome.tabs.sendMessage(tabId, {type:'reader-navigation'}, {frameId:0});
  }).catch(() => {});
}
chrome.webNavigation.onBeforeNavigate.addListener(event=>void noteCleanupNavigation(event).catch(()=>{}));
chrome.webNavigation.onHistoryStateUpdated.addListener(notifyNavigation);
chrome.webNavigation.onReferenceFragmentUpdated.addListener(notifyNavigation);
chrome.tabs.onUpdated.addListener((_id,change,tab) => {
  if ((change.url||change.status==='complete')&&!tab.incognito&&!tab.pendingUrl&&tab.url) {
    void changedReader(tab.url).catch(()=>{});
  }
  if ((!change.url && change.status !== 'complete') || !tab.active || tab.incognito || tab.pendingUrl ||
      !describeOfficialReader(webUrl(tab.url))?.chapter) return;
  void chrome.windows.get(tab.windowId).then(window => {
    if (window.type === 'normal') return rememberOpenReaders([tab]);
  }).catch(console.error);
});
chrome.permissions.onRemoved.addListener(() => void serialized(configureReaders).catch(console.error));
chrome.permissions.onAdded.addListener(() => void serialized(configureReaders).catch(console.error));
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name===automaticAlarm) void accountOperation(()=>tickAutomatic()).catch(()=>{});
  if (alarm.name.startsWith(inboxAlarmPrefix)) void accountOperation(()=>restoreInbox(alarm.name.slice(inboxAlarmPrefix.length))).catch(()=>{});
  if (alarm.name===feedAlarm) void runScheduledFeed().catch(()=>{});
  if (alarm.name.startsWith(interestAlarmPrefix)) void accountOperation(()=>tickInterests(alarm.name.slice(interestAlarmPrefix.length))).catch(()=>{});
  if (alarm.name.startsWith(manifestAlarmPrefix)) void accountOperation(()=>restoreManifest(alarm.name.slice(manifestAlarmPrefix.length))).catch(()=>{});
  if (alarm.name.startsWith(readingAlarmPrefix)) void accountOperation(()=>tickReadingJob(alarm.name.slice(readingAlarmPrefix.length),{
    remaining:readingDrainAttempts,deadline:Date.now()+readingDrainWindowMs,
  })).catch(()=>{});
  if (alarm.name === linkAlarm) void accountOperation(pollLink).catch(() => {});
  if (alarm.name.startsWith(gameAlarmPrefix)) void accountOperation(()=>tickGameJob(alarm.name.slice(gameAlarmPrefix.length))).catch(()=>{});
});
chrome.runtime.onInstalled.addListener(() => {
  void accountOperation(resumeProfileAccount).catch(()=>{});
  void serialized(configureReaders).catch(console.error);
});
chrome.runtime.onStartup.addListener(() => {
  void rescheduleFeeds().catch(()=>{});
  void accountOperation(resumeProfileAccount).catch(() => {});
  void accountOperation(restoreReadingAlarm).catch(()=>{});
  void accountOperation(restoreGameJob).catch(()=>{});
  void accountOperation(restoreManifest).catch(()=>{});
});
registerAssistance();
// An unpacked worker can start on browser launch without receiving onStartup.
void accountOperation(async()=>{
  const {account}=await linkedStatus();
  if (account) await initialAutomatic(accountKey(account));
}).catch(()=>{});
void accountOperation(()=>restoreInbox()).catch(()=>{});
void rescheduleFeeds().catch(()=>{});
void accountOperation(restoreReadingAlarm).catch(()=>{});
void accountOperation(restoreGameJob).catch(()=>{});
void accountOperation(restoreManifest).catch(()=>{});
