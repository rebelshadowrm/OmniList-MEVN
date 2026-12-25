import {all, get} from './core/db.js';
import {captureBrowser, cleanupPreview, inspectBrowser, restoreArchive, saveCleanupProtection} from './core/browser.js';
import {describe} from './core/adapters.js';
import {digest} from './core/archive.js';
import {recordReading} from './core/library.js';
import {accountKey, cachedAccountLibrary, compareAccountGames, editEntry, pullAccount, saveAccountGames, syncOne, linkRemote, listRemote, matchRemote, queueAccountTitle, queueCollection, resolveCollectionConflict, resolveConflict} from './core/account.js';
import {visibleToAccount} from './core/account-scope.js';
import {accountOperation, beginLink, cancelLink, checkLink, disconnectLink, linkedAccount, linkedStatus} from './core/linked-account.js';
import {setGameState} from './core/games.js';
import {backlogGroups, captureBacklog} from './core/backlog-browser.js';

let operations = Promise.resolve();
const accountChanged = () => void chrome.runtime.sendMessage({type:'linked-account-changed'}).catch(() => {});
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
async function accountLibrary() {
  const {account} = await linkedStatus();
  return {account, rows:account ? await cachedAccountLibrary(account) : []};
}
function serialized(work) {
  const next = operations.then(work);
  operations = next.catch(() => {});
  return next;
}

async function configureReaders() {
  const config = await get('settings', 'preferences');
  const registered = await chrome.scripting.getRegisteredContentScripts({ids: ['reader']});
  const matches = [];
  for (const host of config?.trackHosts ?? []) {
    const names = /^[a-z].*\.[a-z]+$/.test(host) ? [host, `www.${host}`] : [host];
    for (const name of names) {
      const pattern = `*://${name}/*`;
      if (await chrome.permissions.contains({origins: [pattern]})) matches.push(pattern);
    }
  }
  if (!matches.length && registered.length) await chrome.scripting.unregisterContentScripts({ids: ['reader']});
  if (!matches.length) return;
  const script = {id: 'reader', matches: [...new Set(matches)], js: ['reader.js'], runAt: 'document_idle', persistAcrossSessions: true};
  if (registered.length) await chrome.scripting.updateContentScripts([script]);
  else await chrome.scripting.registerContentScripts([script]);
}

const uiHandlers = {
  'linked-status': () => accountOperation(linkedStatus),
  'device-start': () => accountOperation(beginLink),
  'device-poll': () => accountOperation(async () => {
    const result = await checkLink();
    if (result.state === 'connected') {
      result.libraryReady = await refreshSignedInLibrary().catch(() => false);
      if (result.libraryReady) await chrome.storage.session.set({websiteStartupRead:accountKey(result.account)});
      accountChanged();
    }
    return result;
  }),
  'device-cancel': () => accountOperation(cancelLink),
  'device-disconnect': () => accountOperation(async () => {
    try { await disconnectLink(); } finally {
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
  'account-resume-profile': () => accountOperation(resumeProfileAccount),
  'account-refresh-library': () => accountOperation(async () => {
    if (!await refreshSignedInLibrary()) throw new Error('Sign in or refresh again to finish loading your account library.');
    return accountLibrary();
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
    .map(item => ({id:item.id,title:item.value.media.title,kind:item.value.media.kind}))),
  'account-link-title': ({id,remoteId}) => accountOperation(async () => {
    const account = await linkedAccount();
    await linkRemote(id,account,(await listRemote(account)).find(item => item.id === remoteId));
  }),
  'account-queue-title': ({id,mediaId}) => accountOperation(async () => {await queueAccountTitle(id,await linkedAccount(),mediaId);}),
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
  if (!(config?.trackHosts ?? []).includes(url.hostname.replace(/^www\./, ''))) return null;
  const live = await chrome.tabs.get(sender.tab.id).catch(() => null);
  if (!live?.active || live.url !== message.url || live.pendingUrl || !(await chrome.windows.get(live.windowId)).focused) return null;
  if (message.type === 'reading') return accountOperation(async () => {
    const {account} = await linkedStatus();
    return recordReading(message,account ? accountKey(account) : null);
  });
  const metadata = describe(message.url, null, config.rules);
  if (!metadata || metadata.kind !== 'reading') return null;
  const {chapter, rule} = metadata;
  return {chapter, titleSelector: rule?.titleSelector, chapterSelector: rule?.chapterSelector,
    endSelector: rule?.endSelector, trackPosition: rule?.trackPosition};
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

function notifyNavigation({tabId, frameId}) {
  if (frameId === 0) void chrome.tabs.sendMessage(tabId, {type: 'reader-navigation'}, {frameId: 0}).catch(() => {});
}
chrome.webNavigation.onHistoryStateUpdated.addListener(notifyNavigation);
chrome.webNavigation.onReferenceFragmentUpdated.addListener(notifyNavigation);
chrome.permissions.onRemoved.addListener(() => void serialized(configureReaders).catch(console.error));
chrome.runtime.onInstalled.addListener(() => void serialized(configureReaders).catch(console.error));
chrome.runtime.onStartup.addListener(() => void accountOperation(resumeProfileAccount).catch(() => {}));
