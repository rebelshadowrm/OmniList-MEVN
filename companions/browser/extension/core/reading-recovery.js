import {all,get,put} from './db.js';
import {digest,now,validateArchive} from './archive.js';

const mirrorKey=id=>'readingRecovery|'+id;
const invalid=()=>new Error('The reading recovery copy could not be verified. Keep these tabs open.');
async function validCopy(record,owner,id) {
  if (!record?.readingRecovery||record.id!==id||record.account?.key!==owner||
      record.archive?.id!==id||record.archive.source?.kind!=='browser') return false;
  try {return await digest(validateArchive(record.archive))===record.checksum;}
  catch {return false;}
}

export function restrictReadingArchive(archive,urls) {
  const tabs=archive.tabs.filter(tab=>!tab.pendingUrl&&urls.has(tab.url));
  const windows=new Set(tabs.map(tab=>tab.windowId));
  const groups=new Set(tabs.map(tab=>tab.windowId+'|'+tab.groupId));
  return {...archive,tabs,windows:archive.windows.filter(item=>windows.has(item.id)),
    groups:archive.groups.filter(group=>groups.has(group.windowId+'|'+group.id))};
}

// IndexedDB is the live capture. An independent copy in extension local
// storage must agree before either the preview or the final closure.
export async function requireReadingRecovery(record,owner) {
  const key=mirrorKey(record.id);
  const mirror=(await chrome.storage.local.get(key))[key];
  if (!await validCopy(record,owner,record.id)||!await validCopy(mirror,owner,record.id)||
      mirror.checksum!==record.checksum) throw invalid();
}

export async function saveReadingRecovery(archive,owner) {
  const id=archive.id,key=mirrorKey(id);
  const record={id,archive:validateArchive(archive),checksum:await digest(archive),
    account:{key:owner},readingRecovery:true,liveCapture:true};
  const prior=await get('archives',id);
  if (prior&&(!await validCopy(prior,owner,id)||prior.checksum!==record.checksum)) throw invalid();
  if (!prior) {
    await chrome.storage.local.set({[key]:{...record,liveCapture:false}});
    await put('archives',record);
  }
  const local=await get('archives',id);
  await requireReadingRecovery(local,owner);
  if (!local.verifiedAt) await put('archives',{...local,verifiedAt:now()});
}

export async function restoreReadingRecovery(owner,id,receipts) {
  const record=await get('archives',id);
  const key=mirrorKey(id);
  const copy=await validCopy(record,owner,id)?record:(await chrome.storage.local.get(key))[key];
  if (!await validCopy(copy,owner,id)) throw invalid();
  // Offer only the pages actually closed. Preserve the original window/stack
  // order and skip protected, failed and unselected tabs.
  const closed=new Set((receipts??await all('receipts')).filter(entry=>entry.archiveId===id&&
    entry.kind==='cleanup'&&entry.action==='saved-reading').flatMap(entry=>
    entry.tabs.filter(tab=>tab.state==='closed').map(tab=>JSON.stringify([tab.id,tab.tabId,tab.url]))));
  const tabs=copy.archive.tabs.filter(tab=>closed.has(JSON.stringify([tab.id,tab.tabId,tab.url])));
  return {...copy.archive,tabs};
}
export async function listReadingRecovery(owner) {
  if (!owner) return [];
  const [keys,records,receipts]=await Promise.all([chrome.storage.local.getKeys(),all('archives'),all('receipts')]);
  const ids=new Set(records.filter(record=>record.readingRecovery&&record.account?.key===owner).map(record=>record.id));
  for (const key of keys) if (key.startsWith('readingRecovery|')) ids.add(key.slice('readingRecovery|'.length));
  const copies=[];
  for (const id of ids) {
    const archive=await restoreReadingRecovery(owner,id,receipts).catch(()=>null);
    if (archive?.tabs.length) copies.push({id,archive,account:{key:owner},readingRecovery:true,recoveryVerifiedAt:archive.capturedAt});
  }
  return copies;
}
