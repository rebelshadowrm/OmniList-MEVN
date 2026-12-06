import {linkPage, pollDevice, refreshDevice, revokeDevice, startDevice, supportsLinkHandoff, websitePermissionPattern} from './device-link.js';
import {WEBSITE_ORIGIN} from './website.js';

let operations = Promise.resolve();
export function accountOperation(work) {
  const result = operations.then(work);
  operations = result.catch(() => {});
  return result;
}

const storage = () => chrome.storage.session;
const accountInfo = account => account?.auth === 'device' && account.origin === WEBSITE_ORIGIN
  ? {origin:account.origin,userId:account.userId,name:account.name} : null;
const pendingInfo = pending => pending && pending.expiresAt > Date.now()
  ? {userCode:pending.handoff === true ? null : pending.userCode,handoff:pending.handoff === true,
    nextAt:pending.nextAt,expiresAt:pending.expiresAt} : null;

async function requireWebsitePermission(origin) {
  if (origin !== WEBSITE_ORIGIN) throw new Error('The sign-in origin does not match this build.');
  if (!await chrome.permissions.contains({origins:[websitePermissionPattern(origin)]})) {
    throw new Error('Allow access to this OmniList website to link the account.');
  }
}

// This database belongs to the extension origin. Content scripts use the page's
// IndexedDB origin, and library transfers never open the credentials database.
let credentialDatabase;
function openCredentials() {
  credentialDatabase ??= new Promise((resolve,reject) => {
    const request = indexedDB.open('omnilist-companion-credentials',1);
    request.onupgradeneeded = () => request.result.createObjectStore('session');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch(() => null);
  return credentialDatabase;
}
function credentialOperation(database,mode,work) {
  return new Promise((resolve,reject) => {
    const transaction = database.transaction('session',mode);
    const result = work(transaction.objectStore('session'));
    transaction.oncomplete = () => resolve(result.result);
    transaction.onabort = () => reject(transaction.error);
  });
}
async function loadAccount() {
  const database = await openCredentials();
  return (database && await credentialOperation(database,'readonly',store => store.get('website'))) ??
    (await storage().get('account')).account;
}
async function saveAccount(account) {
  const database = await openCredentials();
  if (database) {
    await credentialOperation(database,'readwrite',store => store.put(account,'website'));
    await storage().remove('account');
  } else {
    await storage().set({account});
  }
}
async function clearAccount() {
  const database = await openCredentials();
  await Promise.all([database && credentialOperation(database,'readwrite',store => store.delete('website')),
    storage().remove('account')]);
}

export async function linkedStatus() {
  const [account,{devicePending,deviceResult}] = await Promise.all([loadAccount(),storage().get(['devicePending','deviceResult'])]);
  if (account && !accountInfo(account)) await clearAccount();
  const pending = pendingInfo(devicePending);
  if (devicePending && !pending) {
    await cancelLink();
    await storeLinkResult({state:'expired_token'});
    return {account:accountInfo(account),pending:null,result:{state:'expired_token'}};
  }
  return {account:accountInfo(account),pending,result:deviceResult};
}

export async function beginLink() {
  if ((await linkedStatus()).account) throw new Error('Disconnect the current account before linking another.');
  const origin = WEBSITE_ORIGIN;
  await requireWebsitePermission(origin);
  const handoff = await supportsLinkHandoff(origin);
  const pending = {...await startDevice(origin),handoff};
  await storage().remove('deviceResult');
  await storage().set({devicePending:pending});
  return pendingInfo(pending);
}

export const cancelLink = () => storage().remove('devicePending');
export const storeLinkResult = result => storage().set({deviceResult:result});

export async function openLinkPage() {
  const {devicePending} = await storage().get('devicePending');
  if (!pendingInfo(devicePending)) throw new Error('Start a new sign-in to reopen the website.');
  await chrome.tabs.create({url:linkPage(devicePending,WEBSITE_ORIGIN),active:true});
}

export async function checkLink() {
  const {devicePending} = await storage().get('devicePending');
  if (!devicePending) return {state:'idle'};
  try {
    await requireWebsitePermission(devicePending.origin);
    const result = await pollDevice(devicePending);
    if (result.pending) {
      await storage().set({devicePending:result.pending});
      return {state:'pending',pending:pendingInfo(result.pending)};
    }
    if (result.account) await saveAccount(result.account);
    await cancelLink();
    return {state:result.state,account:accountInfo(result.account)};
  } catch (error) {
    await cancelLink();
    throw error;
  }
}

async function renew(account) {
  try {
    const updated = await refreshDevice(account);
    await saveAccount(updated);
    return updated;
  } catch (error) {
    if (['invalid_grant','access_denied','expired_token'].includes(error.code) || [401,403].includes(error.status)) {
      await clearAccount();
      throw new Error('The website session ended. Link the account again.');
    }
    throw error;
  }
}

export async function linkedAccount() {
  let account = await loadAccount();
  if (!accountInfo(account)) throw new Error('Link your website account first.');
  await requireWebsitePermission(account.origin);
  if (account.expiresAt <= Date.now()+15000) account = await renew(account);
  // Refresh rotation is serialized by accountOperation and each new pair is persisted immediately.
  return {...account,renew:async () => {
    return renew(await loadAccount());
  }};
}

export async function disconnectLink() {
  await cancelLink();
  await storage().remove('deviceResult');
  const account = await loadAccount();
  if (!accountInfo(account)) return clearAccount();
  try {
    const live = await linkedAccount();
    try { await revokeDevice(live); }
    catch (error) {
      if (![401,403].includes(error.status)) throw error;
      await revokeDevice(await live.renew());
    }
  } catch {
    if (!await loadAccount()) return;
    throw new Error('Local credentials cleared. The website did not confirm revocation. Check sessions on its link page.');
  } finally {
    await clearAccount();
  }
}
