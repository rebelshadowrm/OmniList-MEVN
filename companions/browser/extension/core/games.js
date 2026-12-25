import {all, get, put, transaction} from './db.js';
import {sourceKey} from './game-source.js';
import {visibleToAccount} from './account-scope.js';

export const gameStates = ['pending', 'seen', 'followed', 'dismissed'];
export const gameState = entry => gameStates.includes(entry?.gameReview) ? entry.gameReview : entry?.following === true ? 'followed' : 'pending';

export function setGameState(id, state, owner = null) {
  if (!gameStates.includes(state)) throw new Error('Choose a valid game review state.');
  return transaction(['entries'], 'readwrite', async store => {
    const entries = store('entries');
    const entry = await entries.get(id);
    if (entry?.kind !== 'game' || !visibleToAccount(entry,owner)) throw new Error('This game discovery is unavailable.');
    await entries.put({...entry, gameReview:state});
  });
}

export const evidenceId = owner => 'game-evidence|' + (owner ?? 'guest');
const value = (text,limit = 100) => typeof text === 'string' && text.trim() && text.length <= limit;
const object = value => value && typeof value === 'object' && !Array.isArray(value);

export async function importGameEvidence(file, owner = null) {
  if (file?.format !== 'omnilist.game-evidence' || file.version !== 1 ||
      !Array.isArray(file.records) || file.records.length > 20000) throw new Error('Choose a version 1 game evidence file.');
  const observations = {};
  for (const record of file.records) {
    const {provider, externalId} = record?.source ?? {};
    const {desktop, catalog} = record ?? {};
    const key = sourceKey(provider, externalId);
    if (!key || (!desktop && !catalog) || Object.hasOwn(observations, key)) throw new Error('Game evidence requires unique exact source IDs.');
    if (desktop !== undefined && (!object(desktop) || typeof desktop.installed !== 'boolean' ||
        (desktop.saveOnly !== undefined && typeof desktop.saveOnly !== 'boolean') ||
        [desktop.version, desktop.channel].some(text => text !== undefined && !value(text))) ||
        catalog !== undefined && (!object(catalog) || [catalog.latestVersion,catalog.channel,catalog.sourceRecordId].some(text => text !== undefined && !value(text)) ||
        catalog.newRelease !== undefined && typeof catalog.newRelease !== 'boolean')) throw new Error('Game evidence contains an invalid observation.');
    // Copy only the fields the browser uses. Raw paths, URLs and other attributes never enter this store.
    observations[key] = {
      ...(desktop && {desktop:{installed:desktop.installed, saveOnly:desktop.saveOnly, version:desktop.version, channel:desktop.channel}}),
      ...(catalog && {catalog:{latestVersion:catalog.latestVersion, channel:catalog.channel,
        sourceRecordId:catalog.sourceRecordId, newRelease:catalog.newRelease}}),
    };
  }
  await put('settings', {id:evidenceId(owner), observations});
  return file.records.length;
}

function compareVersions(installed, latest) {
  const parse = text => {
    const match = typeof text === 'string' && /^v?(\d+(?:\.\d+){0,7})$/i.exec(text);
    return match ? match[1].split('.').map(BigInt) : null;
  };
  const a = parse(installed), b = parse(latest);
  if (!a || !b) return null;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((b[i] ?? 0n) > (a[i] ?? 0n)) return 1;
    if ((b[i] ?? 0n) < (a[i] ?? 0n)) return -1;
  }
  return 0;
}

export function accountGameEvidence(match, catalog) {
  const installed = match?.installedVersion;
  const played = match?.lastPlayedVersion;
  const labels = [];
  if (value(installed?.value,160)) labels.push('Installed in account ' + installed.value);
  if (value(played?.value,160)) labels.push('Last played ' + played.value);
  const sameSource = !installed?.sourceRecordId || installed.sourceRecordId === catalog?.sourceRecordId;
  if (value(installed?.value,160) && value(installed.channel) && installed.channel === catalog?.channel && sameSource &&
      compareVersions(installed.value,catalog.latestVersion) === 1) {
    labels.push('Update candidate ' + catalog.latestVersion + ' (cached catalog)');
  }
  return labels;
}

export function gameAssessment(entry, evidence) {
  const matches = (entry.identities ?? []).map(id => evidence?.[id]).filter(Boolean);
  if (matches.length !== 1) return {label:'Unknown'};
  const {desktop, catalog} = matches[0];
  if (desktop?.installed === true) {
    const comparable = desktop.channel && desktop.channel === catalog?.channel;
    return {label:comparable && compareVersions(desktop.version, catalog.latestVersion) === 1 ? 'Update' : 'Installed',
      installedVersion:desktop.version, installedChannel:desktop.channel, latestVersion:catalog?.latestVersion, catalogChannel:catalog?.channel};
  }
  if (desktop?.installed === false && catalog?.newRelease === true) return {label:'New', latestVersion:catalog.latestVersion};
  return {label:'Unknown'};
}

export async function gameInbox(owner = null) {
  const [entries, evidence] = await Promise.all([all('entries'), get('settings', evidenceId(owner))]);
  return entries.filter(entry => entry.kind === 'game' && visibleToAccount(entry,owner))
    .map(entry => ({entry, assessment:gameAssessment(entry, evidence?.observations)}));
}
