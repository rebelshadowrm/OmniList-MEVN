import {ARCHIVE_FORMAT, VERSION, capturedUrl, digest, validateArchive, webUrl} from './archive.js';
import {describe} from './adapters.js';
import {gameAssessment} from './games.js';
import {providerHost} from './game-source.js';
import {groupKey, indexGroups, keepOpenReason, protectionPolicy} from './keep-open.js';
import {gameDiscoveries} from './transfer.js';

export const omissionLabels = {
  protected:'Keep-open rules', uncertain:'Unverified tab or stack metadata', pending:'Pending navigation',
  missingUrl:'Missing or unsupported URL', f95Listing:'F95 listing or non-thread',
  itchNonProject:'itch.io non-project page', other:'Other sites',
};

export function backlogWindows(archive) {
  if (archive?.format !== ARCHIVE_FORMAT || archive.version !== VERSION || !Array.isArray(archive.tabs) ||
      !Array.isArray(archive.windows) || !Array.isArray(archive.groups)) {
    throw new Error('Choose an OmniList session JSON export (version 1).');
  }
  return archive.windows.filter(window => Number.isSafeInteger(window?.id));
}

export function scopeBacklog(archive, windowId, groupId) {
  const windows = backlogWindows(archive);
  if (!Number.isSafeInteger(windowId) || !windows.some(window => window.id === windowId)) throw new Error('Select one archived window.');
  const groups = archive.groups.filter(group => group?.windowId === windowId);
  if (groupId !== undefined && (!Number.isSafeInteger(groupId) || !groups.some(group => group.id === groupId))) {
    throw new Error('The selected stack is unavailable in this window.');
  }
  const tabs = archive.tabs.filter(tab => tab?.windowId === windowId && (groupId === undefined || tab.groupId === groupId));
  const inScope = new Set(tabs.map(tab => tab.groupId));
  return validateArchive({format:ARCHIVE_FORMAT, version:VERSION, id:crypto.randomUUID(), capturedAt:archive.capturedAt,
    source:{kind:archive.source?.kind, previewOnly:true},
    windows:windows.filter(window => window.id === windowId), groups:groups.filter(group => inScope.has(group.id)), tabs});
}

export function previewBacklog(archive, {keepOpen, evidence, catalog} = {}) {
  validateArchive(archive);
  if (archive.windows.length !== 1 || archive.tabs.some(tab => tab.windowId !== archive.windows[0].id)) {
    throw new Error('A backlog preview must contain just the selected window.');
  }
  const groups = indexGroups(archive.groups);
  const policy = protectionPolicy(keepOpen);
  const records = new Map();
  const omitted = [];
  const omissions = Object.fromEntries(Object.keys(omissionLabels).map(key => [key,0]));
  const providers = {F95:0, ITCHIO:0};
  for (const tab of archive.tabs) {
    const raw = capturedUrl(tab);
    const url = webUrl(raw);
    const group = groups.get(groupKey(tab.windowId, tab.groupId));
    const observation = {url:raw, title:tab.title ?? null, stack:group?.title ?? null, index:tab.index};
    const reason = url ? keepOpenReason({...tab, url:raw}, groups, policy) : null;
    const provider = url && providerHost(url);
    const metadata = provider && describe(raw, tab.title);
    let code;
    if (tab.pendingUrl) code = 'pending';
    else if (!url) code = 'missingUrl';
    else if (reason?.startsWith('F95 listings')) code = 'f95Listing';
    else if (reason) code = reason.startsWith('Kept open') ? 'protected' : 'uncertain';
    else if (metadata?.kind !== 'game') code = provider === 'ITCHIO' ? 'itchNonProject' : provider === 'F95' ? 'f95Listing' : 'other';
    if (code) {
      omissions[code]++;
      omitted.push({...observation, code});
      continue;
    }
    let row = records.get(metadata.key);
    if (!row) {
      row = {...metadata, observations:[], assessment:gameAssessment({identities:[metadata.key]}, evidence),
        catalog:catalog?.get(metadata.key) ?? null};
      records.set(row.key,row);
      providers[metadata.source]++;
    }
    row.observations.push(observation);
  }
  const games = [...records.values()];
  let exactDuplicates = 0;
  for (const row of games) {
    row.exactDuplicates = row.observations.length - new Set(row.observations.map(item => item.url)).size;
    exactDuplicates += row.exactDuplicates;
  }
  return {games, omitted, counts:{total:archive.tabs.length, recognized:archive.tabs.length - omitted.length, unique:games.length,
    duplicates:archive.tabs.length - omitted.length - games.length, exactDuplicates, omitted:omitted.length, providers, omissions}};
}

export async function previewDiscoveries(preview, capturedAt, {mixed = false} = {}) {
  const entries = await Promise.all(preview.games.map(async game => {
    const h = await digest(game.key);
    const id = h.slice(0,8) + '-' + h.slice(8,12) + '-5' + h.slice(13,16) + '-8' + h.slice(17,20) + '-' + h.slice(20,32);
    const fallback = game.source === 'F95' ? 'F95 thread ' + game.externalId : game.externalId.replace('/', ' ');
    const clean = game.title && !/[\x00-\x1f\x7f\\]|(?:[a-z][a-z\d.+-]*:\/|(?:file|https?|ftp):|\bwww\.)|(?:^|\s)(?:\.{1,2})?\/|(?:^|\s)~\//i.test(game.title);
    return {id, title:clean ? game.title.slice(0,180) : fallback, identities:[game.key], aliases:[], createdAt:new Date(capturedAt).toISOString()};
  }));
  return gameDiscoveries(entries, {mixed});
}
