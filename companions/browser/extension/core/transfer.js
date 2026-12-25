import {stores, transaction} from './db.js';
import {digest, now, validateArchive} from './archive.js';
import {discoverySource} from './game-source.js';
import {visibleToAccount} from './account-scope.js';
import {evidenceId} from './games.js';

export async function backupLibrary(accountKey = null) {
  const data = await transaction(stores, 'readonly', async store => Object.fromEntries(await Promise.all(
    stores.map(async name => [name, await store(name).all()]),
  )));
  for (const name of ['entries','collections']) data[name] = data[name].filter(row => visibleToAccount(row,accountKey));
  data.outbox = data.outbox.filter(row => accountKey && row.accountKey === accountKey);
  data.remote = data.remote.filter(row => accountKey && row.key === accountKey);
  data.settings = data.settings.filter(row => (!row.id.startsWith('sync|') || row.id === 'sync|' + accountKey) &&
    (!row.id.startsWith('game-evidence') || row.id === evidenceId(accountKey)));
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
