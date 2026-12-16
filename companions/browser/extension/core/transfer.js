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

export function restorePrivateReading(backup,owner) {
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
  return transaction(['entries','settings'],'readwrite',async store => {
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
      await table.put(row);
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
    await settings.put({...config,rules});
    return {added,conflicts};
  });
}

export async function backupLibrary(accountKey = null) {
  const data = await transaction(stores, 'readonly', async store => Object.fromEntries(await Promise.all(
    stores.map(async name => [name, await store(name).all()]),
  )));
  for (const name of ['entries','collections']) data[name] = data[name].filter(row => visibleToAccount(row,accountKey));
  data.outbox = data.outbox.filter(row => accountKey && row.accountKey === accountKey);
  data.remote = data.remote.filter(row => accountKey && row.key === accountKey);
  data.settings = data.settings.filter(row => (!row.id.startsWith('sync|') || row.id === 'sync|' + accountKey) &&
    !row.id.startsWith('private-reading|') && (!row.id.startsWith('game-evidence') || row.id === evidenceId(accountKey)));
  const prefs = data.settings.find(row => row.id === 'preferences');
  if (prefs?.rules) prefs.rules = privateRulesForAccount(prefs,accountKey);
  return {format: 'omnilist.browser-library', version: 1, exportedAt: now(), data};
}

export async function restoreLibrary(backup) {
  if (backup?.format !== 'omnilist.browser-library' || backup.version !== 1 || !backup.data) throw new Error('This file is not a version 1 library backup.');
  for (const name of stores) {
    const rows = backup.data[name] ?? (name === 'remote' ? [] : null);
    if (!Array.isArray(rows) || rows.some(row => !row || typeof row.id !== 'string' || !row.id) ||
        new Set(rows.map(row => row.id)).size !== rows.length) throw new Error(`Invalid rows in ${name}.`);
  }
  for (const record of backup.data.archives) {
    validateArchive(record.archive);
    if (record.id !== record.archive.id || await digest(record.archive) !== record.checksum) throw new Error('Archive checksum mismatch in library backup.');
  }
  for (const entry of backup.data.entries) {
    if (typeof entry.title !== 'string' || !Array.isArray(entry.references) || !Array.isArray(entry.identities) ||
        !Array.isArray(entry.aliases) || !Array.isArray(entry.tags) || !entry.progress ||
        [...entry.identities, ...entry.aliases, ...entry.tags].some(value => typeof value !== 'string') ||
        entry.references.some(ref => typeof ref?.url !== 'string')) throw new Error('Invalid library entry.');
  }
  for (const collection of backup.data.collections) {
    if (typeof collection.name !== 'string' || !collection.members || typeof collection.members !== 'object') throw new Error('Invalid collection.');
  }
  return transaction(stores, 'readwrite', async store => {
    let added = 0;
    const conflicts = [];
    for (const name of stores) {
      const table = store(name);
      const current = new Map((await table.all()).map(row => [row.id, row]));
      for (const row of backup.data[name] ?? []) {
        if (!current.has(row.id)) {
          // A library backup can restore the data. Cleanup still requires the standalone session file.
          await table.put(name === 'archives' ? {...row, verifiedAt: null} : row);
          added++;
        } else if (JSON.stringify(current.get(row.id)) !== JSON.stringify(row)) {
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
