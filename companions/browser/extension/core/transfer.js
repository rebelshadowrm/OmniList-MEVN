import {stores, transaction} from './db.js';
import {digest, now, validateArchive, webUrl} from './archive.js';
import {normalizeRule} from './adapters.js';
import {discoverySource} from './game-source.js';
import {privateRulesForAccount,visibleToAccount} from './account-scope.js';
import {evidenceId} from './games.js';

const privateFormat = 'omnilist.private-reading-recovery';
export const isPrivateReadingBackup = data => data?.format === privateFormat;
const savedPrivateEntry = (entry,owner) => entry?.kind === 'reading' && entry.account?.privateReading === true &&
  entry.account.key === owner && /^[a-f\d]{24}$/i.test(entry.account.trackingId ?? '');
const ruleScope = rule => rule.origin ?? rule.host;

function recoveryRule(rule,owner) {
  const normal = normalizeRule(rule);
  if (rule.alias) {
    const alias = webUrl(rule.alias.origin);
    if (!alias || alias.origin !== rule.alias.origin) throw new Error('Invalid private source alias.');
    const validated = normalizeRule({host:alias.host,origin:alias.origin,path:rule.alias.path});
    normal.alias = {origin:validated.origin,path:validated.path};
  }
  return {...normal,owner};
}

function recoveryEntry(entry,owner) {
  if (!savedPrivateEntry(entry,owner) || typeof entry.id !== 'string' || !entry.id || typeof entry.title !== 'string' ||
      !Array.isArray(entry.references) || entry.references.some(ref => !webUrl(ref?.url)) ||
      [entry.progress?.resumeUrl,entry.resumeCandidate?.url].some(url => url != null && !webUrl(url)) ||
      ![entry.identities,entry.aliases,entry.tags].every(list => Array.isArray(list) && list.every(value => typeof value === 'string')) ||
      !entry.progress || typeof entry.progress !== 'object' || Array.isArray(entry.progress)) throw new Error('Invalid private reading entry.');
  return {
    id:entry.id,title:entry.title,kind:'reading',identities:entry.identities,aliases:entry.aliases,tags:entry.tags,
    references:entry.references,progress:entry.progress,resumeCandidate:entry.resumeCandidate,personalStatus:entry.personalStatus,
    rating:entry.rating,createdAt:entry.createdAt,shareResume:false,
    account:{key:owner,privateReading:true,trackingId:entry.account.trackingId},
  };
}

export function backupPrivateReading(owner) {
  if (!owner) throw new Error('Sign in to back up saved private reading.');
  return transaction(['entries','settings'],'readonly',async store => {
    const entries = (await store('entries').all()).filter(entry => savedPrivateEntry(entry,owner)).map(entry => recoveryEntry(entry,owner));
    const urls = entries.flatMap(entry => [entry.progress.resumeUrl,entry.resumeCandidate?.url,...entry.references.map(ref => ref.url)]);
    const origins = new Set(urls.map(url => webUrl(url)?.origin).filter(Boolean));
    const hosts = new Set([...origins].map(origin => new URL(origin).host.replace(/^www\./,'')));
    const config = await store('settings').get('preferences');
    const rules = privateRulesForAccount(config,owner).filter(rule => (
      rule.origin ? origins.has(rule.origin) : hosts.has(rule.host)) || origins.has(rule.alias?.origin));
    return {format:privateFormat,version:1,owner,exportedAt:now(),entries,
      rules:rules.filter((rule,index) => rules.findIndex(item => ruleScope(item) === ruleScope(rule)) === index)
        .map(rule => recoveryRule(rule,owner))};
  });
}

export function restorePrivateReading(backup,owner,{preview=false}={}) {
  if (!owner || backup.owner !== owner) throw new Error('Sign in to the same OmniList account that made this private reading backup.');
  if (!isPrivateReadingBackup(backup) || backup.version !== 1 || !Array.isArray(backup.entries) || !Array.isArray(backup.rules)) {
    throw new Error('This file is not a version 1 private reading backup.');
  }
  const entries = backup.entries.map(entry => recoveryEntry(entry,owner));
  const restoredRules = backup.rules.map(rule => {
    if (rule.owner !== owner) throw new Error('Private source rule belongs to a different account.');
    return recoveryRule(rule,owner);
  });
  if (new Set(entries.map(row => row.id)).size !== entries.length ||
      new Set(entries.map(row => row.account.trackingId)).size !== entries.length ||
      new Set(restoredRules.map(ruleScope)).size !== restoredRules.length) throw new Error('Duplicate private reading backup records.');
  return transaction(['entries','settings'],preview?'readonly':'readwrite',async store => {
    const table = store('entries');
    const current = await table.all();
    const ids = new Map(current.map(entry => [entry.id,entry]));
    const tracking = new Set(current.filter(entry => savedPrivateEntry(entry,owner)).map(entry => entry.account.trackingId));
    const conflicts = [];
    let added = 0;
    for (const row of entries) {
      const old = ids.get(row.id);
      if (old || tracking.has(row.account.trackingId)) {
        if (!savedPrivateEntry(old,owner) || JSON.stringify(recoveryEntry(old,owner)) !== JSON.stringify(row)) conflicts.push({store:'entries',id:row.id});
        continue;
      }
      if (!preview) await table.put(row);
      added++;
    }
    const settings = store('settings');
    const config = await settings.get('preferences') ?? {id:'preferences'};
    const rules = [...(config.rules ?? [])];
    for (const rule of restoredRules) {
      const old = rules.find(item => item.owner === owner && ruleScope(item) === ruleScope(rule));
      if (!old) { rules.push(rule); added++; }
      else if (JSON.stringify(recoveryRule(old,owner)) !== JSON.stringify(rule)) conflicts.push({store:'settings',id:ruleScope(rule)});
    }
    if (!preview) await settings.put({...config,rules});
    return {added,conflicts};
  });
}

export async function libraryReceipts(owner=null) {
  return transaction(['receipts','archives'],'readonly',async store=>{
    const ids=new Set((await store('archives').all()).filter(row=>visibleToAccount(row,owner)).map(row=>row.id));
    return (await store('receipts').all()).filter(row=>ids.has(row.archiveId));
  });
}

export async function backupLibrary(accountKey = null) {
  const data = await transaction(stores, 'readonly', async store => Object.fromEntries(await Promise.all(
    stores.map(async name => [name,name==='settings'?await portableSettings(store(name),accountKey):
      ['outbox','remote'].includes(name)?[]:await store(name).all()]),
  )));
  for (const name of ['entries','collections','archives']) data[name] = data[name].filter(row => visibleToAccount(row,accountKey));
  data.entries=data.entries.map(withoutFeed);
  const archived=new Set(data.archives.map(row=>row.id));
  data.reviews=data.reviews.filter(row=>archived.has(row.id));
  data.receipts=data.receipts.filter(row=>archived.has(row.archiveId));
  return {format: 'omnilist.browser-library', version: 1, exportedAt: now(),owner:accountKey,data};
}

// Never export private feed endpoints, device approvals, active work queues
// or raw HTTP diagnostics. Restoring data must not initiate a network request.
function withoutFeed({feed,feedUrl,...entry}) { return entry; }
async function portableSettings(table,owner) {
  const rows=await Promise.all([table.get('preferences'),table.get(evidenceId(owner)),
    ...(owner?[table.prefixed('reading-batch|'+owner+'|source|')]:[])]);
  return rows.flat().filter(Boolean).map(row=>portableSetting(row,owner)).filter(Boolean);
}
function portableSetting(row,owner) {
  const {id}=row;
  const only=keys=>Object.fromEntries(keys.filter(key=>Object.hasOwn(row,key)).map(key=>[key,row[key]]));
  if (id==='preferences') {
    const prefs=only(['id','collapsed','sort','sourceIcons','clickMode','reuseTab','keepOpen']);
    if (row.rules) prefs.rules=privateRulesForAccount(row,owner);
    return prefs;
  }
  if (id===evidenceId(owner)) return only(['id','observations']);
  if (owner&&id.startsWith('reading-batch|'+owner+'|source|')) {
    // Keep the local positions but reacquire server bindings, lookup evidence,
    // user permissions and live tab authority on this device.
    return only(['id','root','entryIds','observations','originals','observationEvents','resumeChoiceNeeded']);
  }
}

const object=value=>value&&typeof value==='object'&&!Array.isArray(value);
function validateLocalData(data,owner) {
  for (const review of data.reviews) {
    if (!object(review.decisions)||!object(review.applied)||!Array.isArray(review.rows)||
        review.rows.some(row=>typeof row?.id!=='string'||typeof row.title!=='string'||!Array.isArray(row.matches)||
          !Array.isArray(row.tabs)||row.tabs.some(tab=>!object(tab)))) throw new Error('Invalid import review.');
  }
  for (const receipt of data.receipts) {
    if (receipt.kind!=='cleanup') continue;
    if (typeof receipt.startedAt!=='string'||!Array.isArray(receipt.tabs)||receipt.tabs.some(tab=>!object(tab))||
        receipt.keptOpen!=null&&(!Array.isArray(receipt.keptOpen)||receipt.keptOpen.some(tab=>typeof tab?.reason!=='string'))) {
      throw new Error('Invalid cleanup receipt.');
    }
  }
  for (const row of data.settings) {
    if (row.id==='preferences'&&row.rules!=null&&(!Array.isArray(row.rules)||row.rules.some(rule=>!object(rule)))) {
      throw new Error('Invalid private reader rules.');
    }
    if (row.id===evidenceId(owner)&&!object(row.observations)) throw new Error('Invalid game evidence.');
    if (!owner||!row.id.startsWith('reading-batch|'+owner+'|source|')) continue;
    if (row.root!=null&&!webUrl(row.root)||
        row.entryIds!=null&&(!Array.isArray(row.entryIds)||row.entryIds.some(id=>typeof id!=='string'))||
        ['observations','originals','observationEvents'].some(name=>row[name]!=null&&
          (!Array.isArray(row[name])||row[name].some(item=>!webUrl(name==='observationEvents'?item?.resumeUrl:item?.url))))) {
      throw new Error('Invalid reading positions.');
    }
  }
}

export async function restoreLibrary(backup,owner=null,{preview=false}={}) {
  if (backup?.format !== 'omnilist.browser-library' || backup.version !== 1 || !backup.data) throw new Error('This file is not a version 1 library backup.');
  if (backup.owner&&backup.owner!==owner) throw new Error('Sign in to the account that made this library backup.');
  for (const name of stores) {
    const rows = backup.data[name] ?? (name === 'remote' ? [] : null);
    if (!Array.isArray(rows) || rows.some(row => !row || typeof row.id !== 'string' || !row.id) ||
        new Set(rows.map(row => row.id)).size !== rows.length) throw new Error(`Invalid rows in ${name}.`);
  }
  for (const record of backup.data.archives) {
    validateArchive(record.archive);
    if (record.id !== record.archive.id || await digest(record.archive) !== record.checksum) throw new Error('Archive checksum mismatch in library backup.');
  }
  if (['entries','collections','archives'].some(name=>backup.data[name].some(row=>!visibleToAccount(row,owner)))||
      backup.data.outbox.some(row=>!owner||row.accountKey!==owner)||
      (backup.data.remote??[]).some(row=>!owner||row.key!==owner)) {
    throw new Error('This backup contains data for a different account.');
  }
  for (const entry of backup.data.entries) {
    if (typeof entry.title !== 'string' || !Array.isArray(entry.references) || !Array.isArray(entry.identities) ||
        !Array.isArray(entry.aliases) || !Array.isArray(entry.tags) || !object(entry.progress) ||
        [...entry.identities, ...entry.aliases, ...entry.tags].some(value => typeof value !== 'string') ||
        [entry.progress.resumeUrl,entry.resumeCandidate?.url].some(url=>url!=null&&!webUrl(url)) ||
        entry.references.some(ref => !webUrl(ref?.url))) throw new Error('Invalid library entry.');
  }
  for (const collection of backup.data.collections) {
    if (typeof collection.name !== 'string' || !object(collection.members)) throw new Error('Invalid collection.');
  }
  validateLocalData(backup.data,owner);
  return transaction(stores, preview?'readonly':'readwrite', async store => {
    let added = 0;
    const conflicts = [];
    const archives=new Set(backup.data.archives.map(row=>row.id));
    const blockedEntries=new Set();
    for (const name of ['entries',...stores.filter(name=>name!=='entries')]) {
      if (name==='outbox'||name==='remote') continue;
      const table = store(name);
      const current = new Map((await table.all()).map(row => [row.id, row]));
      const identities=name==='entries'?new Set([...current.values()].filter(entry=>visibleToAccount(entry,owner))
        .flatMap(entry=>entry.identities??[])):null;
      for (const raw of backup.data[name] ?? []) {
        if (name==='reviews'&&!archives.has(raw.id)||name==='receipts'&&!archives.has(raw.archiveId)) continue;
        const portable=item=>name==='entries'?withoutFeed(item):name==='settings'?portableSetting(item,owner):item;
        const row=portable(raw);
        if (!row) continue;
        if (!current.has(row.id)) {
          // Another device may have observed the same exact source under a
          // different local ID. Never add a second work or redirect its links.
          if (name==='entries'&&row.identities.some(key=>identities.has(key))||
              name==='settings'&&row.entryIds?.some(id=>blockedEntries.has(id))||
              name==='collections'&&Object.keys(row.members).some(id=>blockedEntries.has(id))||
              name==='reviews'&&Object.values(row.applied??{}).some(id=>blockedEntries.has(id))) {
            if (name==='entries') blockedEntries.add(row.id);
            conflicts.push({store:name,id:row.id});
            continue;
          }
          if (name==='entries') for (const key of row.identities) identities.add(key);
          // A library backup can restore the data. Cleanup still requires the standalone session file.
          if (!preview) await table.put(name === 'archives' ? {...row,verifiedAt:null,liveCapture:false} : row);
          added++;
        } else if (name==='archives'?current.get(row.id).checksum!==row.checksum:
            JSON.stringify(portable(current.get(row.id))) !== JSON.stringify(row)) {
          if (name==='entries') blockedEntries.add(row.id);
          conflicts.push({store: name, id: row.id});
        }
      }
    }
    return {added, conflicts};
  });
}

export function gameDiscoveries(entries, {mixed = false} = {}) {
  return {
    format: 'omnilist.game-discovery', version: 1, exportedAt: now(),
    records: entries.flatMap(entry => {
      const sources = (entry.identities ?? []).map(discoverySource)
        .filter(source => source && (mixed || source.provider === 'F95'));
      if (!sources.length) return [];
      return [{id: entry.id, title: entry.title, aliases: entry.aliases ?? [], sources, discoveredAt: entry.createdAt}];
    }),
  };
}
