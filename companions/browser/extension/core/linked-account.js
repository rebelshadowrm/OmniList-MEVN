import {linkPage, pollDevice, refreshDevice, revokeDevice, startDevice, websitePermissionPattern} from './device-link.js';
import {WEBSITE_ORIGIN} from './website.js';
import {PERSONAL_ORIGIN} from './personal-origin.js';
import {readWebsiteCapabilities} from './account.js';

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

export function websiteSupport(capabilities,personal=PERSONAL_ORIGIN) {
  const saved=capabilities?.savedWork;
  const missing=[];
  if (personal&&capabilities?.libraryMode!=='personal') missing.push('persistent PC library');
  if (capabilities?.available!==true) missing.push('active Website companion');
  if (capabilities?.deviceLink!==true) missing.push('device linking');
  const canLink=!missing.length;
  if (saved?.revision!==1) missing.push('saved-work revision 1');
  if (saved?.readingBatch!==true||saved?.readingReadback?.revision!==1) missing.push('verified reading');
  if (saved?.privateReading?.revision!==1) missing.push('private reading links');
  if (saved?.gameEnrollment!==true) missing.push('game enrollment');
  if (saved?.gameInterests?.revision!==1||saved?.gameInterests?.privateDetails!==true) missing.push('private F95 details');
  return {canLink,handoff:capabilities?.linkHandoff===true,missing,checkedAt:Date.now()};
}

export async function checkWebsite() {
  await requireWebsitePermission(WEBSITE_ORIGIN);
  if (PERSONAL_ORIGIN&&PERSONAL_ORIGIN!==WEBSITE_ORIGIN) throw new Error('This build points to the wrong PC library.');
  let capabilities;
  try { capabilities=await readWebsiteCapabilities({origin:WEBSITE_ORIGIN}); }
  catch {
    const message=PERSONAL_ORIGIN?'The PC library is unavailable. Start it and retry.':'The hosted Website did not respond. Try again after startup.';
    await storage().set({websiteSupport:{origin:WEBSITE_ORIGIN,checkedAt:Date.now(),unavailable:message,missing:[],canLink:false}});
    throw new Error(message);
  }
  const report=websiteSupport(capabilities);
  await storage().set({websiteSupport:{...report,origin:WEBSITE_ORIGIN}});
  return report;
}

async function ensurePersonalWebsite() {
  if (!PERSONAL_ORIGIN) return;
  const report=await checkWebsite();
  if (!report.canLink) throw new Error('Wrong or incompatible PC Website. Missing '+report.missing.join(', ')+'.');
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

// A panel can verify the owner of a local cache without waiting behind
// a network sync. This read never refreshes or changes credentials.
export async function linkedIdentity() {
  return accountInfo(await loadAccount());
}

export async function linkedStatus() {
  const [account,{devicePending,deviceResult,websiteSupport:report}] = await Promise.all([loadAccount(),storage().get(['devicePending','deviceResult','websiteSupport'])]);
  if (account && !accountInfo(account)) await clearAccount();
  const pending = pendingInfo(devicePending);
  if (devicePending && !pending) {
    await cancelLink();
    await storeLinkResult({state:'expired_token'});
    return {account:accountInfo(account),pending:null,result:{state:'expired_token'}};
  }
  return {account:accountInfo(account),pending,result:deviceResult,support:report?.origin===WEBSITE_ORIGIN?report:null};
}

export async function beginLink() {
  if ((await linkedStatus()).account) throw new Error('Disconnect the current account before linking another.');
  const origin = WEBSITE_ORIGIN;
  const {canLink,handoff,missing}=await checkWebsite();
  if (!canLink) throw new Error('Cannot sign in. Missing '+missing.join(', ')+'.');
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
    await ensurePersonalWebsite();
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
  await ensurePersonalWebsite();
  if (account.expiresAt <= Date.now()+15000) account = await renew(account);
  // Refresh rotation is serialized by accountOperation and each new pair is persisted immediately.
  return {...account,renew:async () => {
    const current=await loadAccount();
    if (current?.userId!==account.userId||current.origin!==account.origin) {
      throw Object.assign(new Error('The linked account changed.'),{status:401});
    }
    return renew(current);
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
