import {advanceReadingJob,beginReadingJob,confirmReadingJob,readReadingJob,readingReviewPage,readingReviewSource,reviewReadingJob} from './core/reading-batch.js';
import {all, get,transaction} from './core/db.js';
import {checkPrivateAliases,loadPrivateAliasCache,privateAliasCache,privateAliasSources} from './core/private-aliases.js';
import {matchReadingSource,readReadingInventory,readingEnrichment,readingEnrichmentQueue,searchReadingAlias,searchReadingProviders,supportsReadingEnrichment,supportsReviewedReading} from './core/account.js';
import {confirmInventorySave,prepareInventorySave} from './core/reading-inventory.js';
import {confirmExactReadingResume,confirmReviewedReadingSave,inspectExactReadingResume,openExactReadingResume,prepareReviewedReadingSave,reviewExactReadingResume} from './core/exact-resume.js';
import {captureBrowser, cleanupPreview, inspectBrowser, restoreArchive, saveCleanupProtection} from './core/browser.js';
import {describe, describeOfficialReader} from './core/adapters.js';
import {digest, webUrl} from './core/archive.js';
import {canReadUrl, grantedReaderOrigins, readerPattern} from './core/reader-access.js';
import {recordReading, rememberOfficialTabs} from './core/library.js';
import {accountKey, cachedAccountLibrary, compareAccountGames, editEntry, forgetReadingScope, pullAccount, refreshReadingScope, saveAccountGames, syncOne, linkRemote, listRemote, matchRemote, queueAccountTitle, queueCollection, resolveCollectionConflict, resolveConflict} from './core/account.js';
import {privateRulesForAccount,visibleToAccount} from './core/account-scope.js';
import {reviewReadingLookup,serialCatalogMatches} from './core/reading-lookup.js';
import {backupPrivateReading,restorePrivateReading} from './core/transfer.js';
import {accountOperation, beginLink, cancelLink, checkLink, disconnectLink, linkedAccount, linkedStatus, openLinkPage, storeLinkResult} from './core/linked-account.js';
import {setGameState} from './core/games.js';
import {backlogGroups, captureBacklog} from './core/backlog-browser.js';
import {confirmPrivateReading, inspectPrivateReading, manageReadingPermission, observePrivateSource, openSavedPrivateSource, preparePrivateReading, privateProgressOptions, privateReadingCandidates, readReadingPermission} from './core/private-reading.js';

let operations = Promise.resolve();
const accountChanged = () => void chrome.runtime.sendMessage({type:'linked-account-changed'}).catch(() => {});
const linkChanged = () => void chrome.runtime.sendMessage({type:'device-link-changed'}).catch(() => {});
const readingAlarmPrefix='omnilist-reading-batch|';
const readingAlarmName=owner=>readingAlarmPrefix+owner;
const readingDrainAttempts=6, readingDrainWindowMs=20000, readingDrainMaxWaitMs=2500;
let readingTimer;
const linkAlarm = 'omnilist-device-link';
let linkTimer;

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
  const permission = connection && await readReadingPermission(connection).catch(() => null);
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
}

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
  if (!job || job.saved || job.finished) {
    await chrome.alarms.clear(alarm);
    return job;
  }
  const due=Date.parse(job.retryAt)||0;
  await chrome.alarms.create(alarm,{when:Math.max(Date.now()+30000,due)});
  // Yield between checks so panel requests and account changes can use the queue.
  // The alarm remains scheduled if the worker loses this short timer.
  const adaptive=job.scan?.adaptive;
  const nextAt=due||(adaptive?Date.now():0);
  const withinDrain=drain?.remaining>0 && job.scan && !job.scan.stopped &&
    job.scan.completed<job.scan.total && nextAt<=drain.deadline;
  if ((adaptive||withinDrain) && nextAt && nextAt-Date.now()<=readingDrainMaxWaitMs) {
    const timer=setTimeout(()=>void accountOperation(()=>{
      if (readingTimer===timer && (adaptive||Date.now()<=drain.deadline)) return tickReadingJob(owner,adaptive?undefined:drain);
    }).catch(()=>{}),Math.max(0,nextAt-Date.now()));
    readingTimer=timer;
  }
  return job;
}

async function restoreReadingAlarm() {
  const {account}=await linkedStatus();
  if (!account) return;
  const owner=accountKey(account);
  const job=await readReadingJob(account);
  if (job&&!job.saved&&!job.finished&&!await chrome.alarms.get(readingAlarmName(owner))) await scheduleReadingJob(job,owner);
}

async function readingBatchAccount(owner) {
  if (owner) {
    const {account}=await linkedStatus();
    if (!account || accountKey(account)!==owner) throw new Error('The linked account changed.');
  }
  const account=await linkedAccount();
  if (owner && accountKey(account)!==owner) throw new Error('The linked account changed.');
  return account;
}

async function tickReadingJob(owner,drain) {
  const account=await readingBatchAccount(owner);
  const before=await readReadingJob(account);
  const job=await scheduleReadingJob(await (before?.receipt?.state==='complete' ?
    confirmReadingJob(account) : advanceReadingJob(account)),accountKey(account),drain&&{
      remaining:drain.remaining-1,deadline:drain.deadline,
    });
  if (!before?.saved && job?.saved) accountChanged();
  return job;
}

const uiHandlers = {
  'reading-batch-status': () => accountOperation(async () => readReadingJob(await linkedAccount())),
  'reading-batch-start': ({allowProviders,migrateMangaK,owner}) => accountOperation(async () => {
    const account=await readingBatchAccount(owner);
    return scheduleReadingJob(await beginReadingJob(account,allowProviders,migrateMangaK===true),accountKey(account));
  }),
  'reading-batch-next': ({owner}) => accountOperation(()=>tickReadingJob(owner)),
  'reading-batch-page': ({offset,owner}) => accountOperation(async () => readingReviewPage(await readingBatchAccount(owner),offset)),
  'reading-batch-source': ({batchId,sourceKey,owner}) => accountOperation(async () =>
    readingReviewSource(await readingBatchAccount(owner),batchId,sourceKey)),
  'reading-batch-review': ({batchId,sourceKey,choiceId,owner}) => accountOperation(async () => {
    const account=await readingBatchAccount(owner);
    const job=await reviewReadingJob(account,batchId,sourceKey,choiceId);
    await pullAccount(account).catch(()=>{});
    accountChanged();
    return job;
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
    try { await disconnectLink(); } finally {
      if (account) await forgetReadingScope(account);
      await scheduleLink(null);
      await chrome.storage.session.remove('websiteStartupRead');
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
  'private-reading-restore': ({backup}) => accountOperation(async () => {
    const {account} = await linkedStatus();
    return restorePrivateReading(backup,account ? accountKey(account) : null);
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
  'reading-inventory-read': ({id,owner}) => accountOperation(async () => {
    const account = await linkedAccount();
    if (accountKey(account) !== owner) throw new Error('The linked account changed.');
    return readReadingInventory(account,id);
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
  capture: captureBrowser,
  'backlog-groups': ({windowId}) => backlogGroups(windowId),
  'backlog-capture': captureBacklog,
  restore: async ({id}) => {
    const record = await get('archives',id);
    if (!record?.verifiedAt) throw new Error('Verify the session JSON before restoring it.');
    if (await digest(record.archive) !== record.checksum) throw new Error('Archive verification failed.');
    return restoreArchive(record.archive);
  },
  'cleanup-preview': ({id, scope}) => serialized(() => cleanupPreview(id, scope)),
  'cleanup-close': () => { throw new Error('Tab closing is disabled in this pilot.'); },
  'cleanup-protection-save': ({rules}) => serialized(() => saveCleanupProtection(rules)),
  'game-review-state': ({id,state}) => accountOperation(async () => {
    const {account} = await linkedStatus();
    return setGameState(id,state,account ? accountKey(account) : null);
  }),
  'reader-refresh': () => serialized(configureReaders),
  'reader-scan-official': scanOpenReaders,
  'sync-progress': () => accountOperation(async () => {
    const account = await linkedAccount();
    const outcomes = [];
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
    return recordReading(message,account ? accountKey(account) : null);
  });
  return accountOperation(async () => {
    const {account} = await linkedStatus();
    const metadata = describe(message.url,null,privateRulesForAccount(config,account ? accountKey(account) : null),{allowAliases:false});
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
  void get('settings','preferences').then(async config => {
    if (await canReadUrl(config,url)) await chrome.tabs.sendMessage(tabId, {type:'reader-navigation'}, {frameId:0});
  }).catch(() => {});
}
chrome.webNavigation.onHistoryStateUpdated.addListener(notifyNavigation);
chrome.webNavigation.onReferenceFragmentUpdated.addListener(notifyNavigation);
chrome.tabs.onUpdated.addListener((_id,change,tab) => {
  if ((!change.url && change.status !== 'complete') || tab.incognito || tab.pendingUrl ||
      !describeOfficialReader(webUrl(tab.url))?.chapter) return;
  void chrome.windows.get(tab.windowId).then(window => {
    if (window.type === 'normal') return rememberOpenReaders([tab]);
  }).catch(console.error);
});
chrome.permissions.onRemoved.addListener(() => void serialized(configureReaders).catch(console.error));
chrome.permissions.onAdded.addListener(() => void serialized(configureReaders).catch(console.error));
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name.startsWith(readingAlarmPrefix)) void accountOperation(()=>tickReadingJob(alarm.name.slice(readingAlarmPrefix.length),{
    remaining:readingDrainAttempts,deadline:Date.now()+readingDrainWindowMs,
  })).catch(()=>{});
  if (alarm.name === linkAlarm) void accountOperation(pollLink).catch(() => {});
});
chrome.runtime.onInstalled.addListener(() => {
  void serialized(configureReaders).catch(console.error);
  void scanOpenReaders().catch(console.error);
});
chrome.runtime.onStartup.addListener(() => {
  void scanOpenReaders().catch(console.error);
  void accountOperation(resumeProfileAccount).catch(() => {});
  void accountOperation(restoreReadingAlarm).catch(()=>{});
});
// An unpacked worker can start on browser launch without receiving onStartup.
void accountOperation(restoreReadingAlarm).catch(()=>{});
