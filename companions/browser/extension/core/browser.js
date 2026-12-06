import {browserArchive, capturedUrl, digest, groupColor, now, validateArchive, webUrl} from './archive.js';
import {all, get, put, transaction} from './db.js';
import {describe} from './adapters.js';
import {gameRow, saveArchive} from './library.js';
import {providerHost} from './game-source.js';
import {indexGroups, keepOpenReason, normalizeProtection, protectionPolicy} from './keep-open.js';

// Enabled only after this build passes isolated restart, upgrade, and restoration tests.
export const CLEANUP_QUALIFIED = true;

let browserSession;
async function sessionId() {
  browserSession ??= (async () => {
    const session = await chrome.storage.session.get('archiveSession');
    if (session.archiveSession) return session.archiveSession;
    const id = crypto.randomUUID();
    await chrome.storage.session.set({archiveSession: id});
    return id;
  })();
  return browserSession;
}

export async function inspectBrowser() {
  const capabilities = {groupsApi: typeof chrome.tabGroups?.query === 'function', sidePanelApi: typeof chrome.sidePanel?.open === 'function', groupError: null};
  const [tabs, windows, groups] = await Promise.all([
    chrome.tabs.query({}),
    chrome.windows.getAll({windowTypes: ['normal', 'popup']}),
    capabilities.groupsApi ? chrome.tabGroups.query({}).catch(error => {
      capabilities.groupError = error.message;
      return [];
    }) : [],
  ]);
  const normal = windows.filter(window => !window.incognito);
  const windowIds = new Set(normal.map(window => window.id));
  return browserArchive(tabs.filter(tab => windowIds.has(tab.windowId)), groups.filter(group => windowIds.has(group.windowId)), normal, capabilities, await sessionId());
}

export async function restoreArchive(data) {
  const archive = validateArchive(data);
  const report = {id: crypto.randomUUID(), kind: 'restore', archiveId: archive.id, startedAt: now(), tabs: [], groups: []};
  const oldWindowIds = new Set(archive.tabs.map(tab => tab.windowId));
  for (const oldWindowId of oldWindowIds) {
    const tabs = archive.tabs.filter(tab => tab.windowId === oldWindowId).sort((a, b) => a.index - b.index);
    const candidates = tabs.filter(tab => webUrl(capturedUrl(tab)));
    for (const tab of tabs.filter(tab => !webUrl(capturedUrl(tab)))) report.tabs.push({id: tab.id, state: 'unsupported', url: capturedUrl(tab)});
    if (!candidates.length) continue;
    let window;
    try {
      window = await chrome.windows.create({url: 'about:blank', focused: false});
    } catch (error) {
      for (const tab of candidates) report.tabs.push({id: tab.id, state: 'error', error: error.message});
      continue;
    }
    const [placeholder] = window.tabs ?? await chrome.tabs.query({windowId:window.id});
    const groups = new Map();
    let created = 0;
    for (const tab of candidates) {
      try {
        const result = await chrome.tabs.create({windowId: window.id, url: capturedUrl(tab), active: false});
        created++;
        const row = {id: tab.id, state: 'restored', tabId: result.id, windowId: window.id};
        report.tabs.push(row);
        if (tab.pinned) {
          try {
            const updated = await chrome.tabs.update(result.id, {pinned:true});
            if (!updated?.pinned) row.warning = 'Browser did not restore pin state.';
          } catch (error) { row.warning = error.message; }
        }
        if (tab.groupId >= 0 && !tab.pinned) {
          if (!groups.has(tab.groupId)) groups.set(tab.groupId, []);
          groups.get(tab.groupId).push(result.id);
        }
      } catch (error) {
        report.tabs.push({id: tab.id, state: 'error', error: error.message});
      }
    }
    if (created && placeholder?.id) {
      try { await chrome.tabs.remove(placeholder.id); } catch { /* A browser may already have replaced the blank tab. */ }
    }
    for (const [oldId, tabIds] of groups) {
      const group = archive.groups.find(group => group.id === oldId && group.windowId === oldWindowId);
      try {
        const groupId = await chrome.tabs.group({tabIds, createProperties: {windowId: window.id}});
        if (group) await chrome.tabGroups.update(groupId, {
          ...(group.title == null ? {} : {title: group.title}),
          ...(groupColor(group.color) ? {color: group.color} : {}),
          ...(group.collapsed == null ? {} : {collapsed: group.collapsed}),
        });
        report.groups.push({oldWindowId, oldId, groupId, state: 'restored'});
      } catch (error) {
        report.groups.push({oldWindowId, oldId, state: 'error', error: error.message});
      }
    }
  }
  report.finishedAt = now();
  await put('receipts', report);
  return report;
}

export async function saveCleanupProtection(value) {
  const rules = normalizeProtection(value);
  await transaction(['settings'], 'readwrite', async store => {
    const settings = store('settings');
    const current = await settings.get('preferences');
    await settings.put({...current, id:'preferences', keepOpen:rules});
  });
  return rules;
}

export async function captureBrowser({mode = 'all', selection} = {}) {
  const [archive, config] = await Promise.all([inspectBrowser(), get('settings', 'preferences')]);
  if (mode === 'selected') {
    if (!Array.isArray(selection) || !selection.length || selection.length > archive.tabs.length) throw new Error('Select at least one available tab.');
    const selected = new Map(selection.map(item => [item.tabId, item]));
    archive.tabs = archive.tabs.filter(tab => {
      const item = selected.get(tab.tabId);
      return item && item.url === tab.url && item.pendingUrl === tab.pendingUrl && item.windowId === tab.windowId && item.groupId === tab.groupId;
    });
    if (archive.tabs.length !== selection.length) throw new Error('Selected tabs changed. Refresh the tab list and select them again.');
  } else if (mode === 'games') {
    const groups = indexGroups(archive.groups);
    const policy = protectionPolicy(config?.keepOpen);
    archive.tabs = archive.tabs.filter(tab => !tab.pendingUrl && describe(tab.url, tab.title)?.source === 'F95' &&
      !keepOpenReason(tab, groups, policy));
  } else if (mode !== 'all') {
    throw new Error('Select a valid capture scope.');
  }
  if (mode !== 'all') {
    if (!archive.tabs.length) throw new Error('No tabs matched the capture scope.');
    const windows = new Set(archive.tabs.map(tab => tab.windowId));
    archive.windows = archive.windows.filter(window => windows.has(window.id));
    archive.groups = archive.groups.filter(group => archive.tabs.some(tab => tab.windowId === group.windowId && tab.groupId === group.id));
  }
  for (const tab of archive.tabs) {
    const metadata = describe(capturedUrl(tab), tab.title, config?.rules);
    if (metadata) tab.detected = {title:metadata.title, chapter:metadata.chapter, source:metadata.source, kind:metadata.kind};
  }
  return saveArchive(archive);
}

function ineligible(saved, current) {
  if (!current || current.id !== saved.tabId) return 'Tab is unavailable.';
  if (current.incognito !== false || current.active !== false || current.pinned !== false) return 'Tab is private, active, pinned or its state could not be verified.';
  if (current.url !== saved.url || current.pendingUrl) return 'URL changed or navigation is pending.';
  if (current.windowId !== saved.windowId || (current.groupId ?? -1) !== saved.groupId) return 'Window or stack membership changed.';
  return null;
}

async function currentCleanupState() {
  const [tabs, settings] = await Promise.all([chrome.tabs.query({}), get('settings', 'preferences')]);
  const groups = await chrome.tabGroups?.query({}).catch(() => []) ?? [];
  return {live:new Map(tabs.map(tab => [tab.id, tab])), groups:indexGroups(groups), policy:protectionPolicy(settings?.keepOpen)};
}

function protectionReason(tab, savedGroups, {live, groups, policy}) {
  return keepOpenReason(tab, savedGroups, policy) || keepOpenReason(live.get(tab.tabId), groups, policy);
}

async function eligibleTabs(id, scope) {
  if (!CLEANUP_QUALIFIED) throw new Error('Browser cleanup is disabled in this build pending isolated restoration validation.');
  const [saved, review, manualCollection] = await Promise.all([
    get('archives', id), get('reviews', id), scope.collectionId ? get('collections', scope.collectionId) : null,
  ]);
  if (!saved?.verifiedAt || !review || saved.archive.source.kind !== 'browser' ||
      saved.archive.source.previewOnly || saved.archive.source.session !== await sessionId()) {
    throw new Error('Cleanup requires a verified and ingested capture from the current browser session.');
  }
  const accepted = new Map();
  for (const row of review.rows) {
    const entryId = review.applied[row.id];
    if (entryId) for (const tab of row.tabs) accepted.set(tab.id, {entryId, game:gameRow(row)});
  }
  const persisted = await all('entries');
  const byEntry = new Map(persisted.map(entry => [entry.id, {
    kind:entry.kind, urls:new Set(entry.references.map(ref => ref.url)),
  }]));
  const state = await currentCleanupState();
  const savedGroups = indexGroups(saved.archive.groups);
  const selected = new Set(scope.entryIds ?? []);
  const keptOpen = [];
  const tabs = saved.archive.tabs.filter(tab => {
    const reviewEntry = accepted.get(tab.id);
    const entryId = reviewEntry?.entryId;
    if (scope.collectionId && (!manualCollection || manualCollection.archiveId !== id ||
        !Object.hasOwn(manualCollection.members, entryId) ||
        (manualCollection.groupId == null ? tab.groupId >= 0 && saved.archive.groups.some(g => g.id === tab.groupId && g.windowId === tab.windowId)
          : manualCollection.groupId !== tab.groupId || manualCollection.windowId !== tab.windowId))) return false;
    if (scope.windowId != null && scope.windowId !== tab.windowId) return false;
    if (scope.groupId != null && scope.groupId !== tab.groupId) return false;
    if (scope.entryIds !== undefined && !selected.has(entryId)) return false;
    if (ineligible(tab, state.live.get(tab.tabId))) return false;
    const reason = protectionReason(tab, savedGroups, state);
    if (reason) {
      keptOpen.push({tabId:tab.tabId, title:tab.title, reason});
      return false;
    }
    const entry = byEntry.get(entryId);
    if (!entry?.urls.has(tab.url)) return false;
    // Cached comparison snapshots and local inbox choices cannot authorize closing a game tab.
    if (reviewEntry.game || entry.kind === 'game' || providerHost(webUrl(tab.url))) {
      keptOpen.push({tabId:tab.tabId,title:tab.title,reason:'Game tabs require live confirmation of the canonical library entry.'});
      return false;
    }
    return true;
  });
  return {saved, tabs, keptOpen};
}

export async function cleanupPreview(id, scope) {
  const {saved, tabs, keptOpen} = await eligibleTabs(id, scope);
  const token = crypto.randomUUID();
  const created = Date.now();
  await chrome.storage.session.set({cleanupPreview: {token, id, scope, created, tabIds: tabs.map(tab => tab.tabId), checksum: saved.checksum}});
  return {token, tabs, keptOpen};
}

export async function closePreview(token) {
  const {cleanupPreview: preview} = await chrome.storage.session.get('cleanupPreview');
  if (!preview || preview.token !== token || Date.now() - preview.created > 10 * 60 * 1000) throw new Error('Generate a fresh cleanup preview.');
  await chrome.storage.session.remove('cleanupPreview');
  const saved = await get('archives', preview.id);
  if (!saved?.verifiedAt || saved.checksum !== preview.checksum || await digest(saved.archive) !== preview.checksum) throw new Error('Archive verification failed.');
  const approved = new Set(preview.tabIds);
  const current = new Set((await eligibleTabs(preview.id, preview.scope)).tabs.map(tab => tab.tabId));
  const tabs = saved.archive.tabs.filter(tab => approved.has(tab.tabId));
  const receipt = {id: crypto.randomUUID(), archiveId: preview.id, kind: 'cleanup', startedAt: now(),
    tabs:tabs.map(tab => ({id:tab.id, tabId:tab.tabId, url:tab.url, state:'checking'}))};
  await put('receipts', receipt);
  const state = await currentCleanupState();
  const savedGroups = indexGroups(saved.archive.groups);
  const requested = [];
  for (const [index, tab] of tabs.entries()) {
    const row = receipt.tabs[index];
    const reason = ineligible(tab, state.live.get(tab.tabId)) || protectionReason(tab, savedGroups, state) ||
      (!current.has(tab.tabId) && 'Verified archive, review or selection no longer applies.');
    if (reason) Object.assign(row, {state:'skipped', reason});
    else requested.push(row);
  }
  if (requested.length) {
    let failure;
    // A single browser call keeps Vivaldi from ungrouping the last member between API calls.
    try { await chrome.tabs.remove(requested.map(row => row.tabId)); }
    catch (error) { failure = error.message; }
    const remaining = new Set((await chrome.tabs.query({})).map(tab => tab.id));
    for (const row of requested) {
      if (remaining.has(row.tabId)) Object.assign(row, {state:'error', error:failure ?? 'The browser retained this tab.'});
      else row.state = 'closed';
    }
  }
  receipt.finishedAt = now();
  await put('receipts', receipt);
  return receipt;
}
