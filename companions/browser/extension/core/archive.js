export const ARCHIVE_FORMAT = 'omnilist.browser-session';
export const VERSION = 1;
const values = new Set(['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange']);
export const groupColor = value => values.has(value) ? value : null;
export const now = () => new Date().toISOString();
export const capturedUrl = tab => tab.url || tab.pendingUrl || null;

// Catalog pages are useful metadata references, never reading captures.
// Do not alter webUrl or old archive bytes, which are also used for recovery.
export function aniListUrl(value) {
  if (!value) return false;
  try {
    const host=(value instanceof URL?value:new URL(value)).hostname.replace(/\.+$/u,'');
    return /(?:^|\.)anilist\.co$/i.test(host);
  } catch { return false; }
}
export const catalogTab=tab=>aniListUrl(tab.url)||aniListUrl(tab.pendingUrl);

// Sign-in handoffs are short-lived credentials, not restorable pages. Preserve
// the occurrence and its position, without retaining the URL or page title.
function containsCredential(url) {
  if (url.username||url.password) return true;
  if (!url.search&&!url.hash) return false;
  return [...url.searchParams.keys(),...new URLSearchParams(url.hash.slice(1)).keys()]
    .some(name=>/^(?:omnilist-code|(?:access[_-]?|auth[_-]?|refresh[_-]?|id[_-]?|session[_-]?|_xf|csrf[_-]?)?token|device_code|api[_-]?key|auth(?:orization)?|password|passwd|session(?:[_-]?id)?|jwt|secret|sig(?:nature)?|cookie|x-amz-(?:credential|security-token|signature))$/i.test(name));
}

export function credentialUrl(value) {
  if (typeof value!=='string'||!/[?#@]/.test(value)) return false;
  try {
    return containsCredential(new URL(value));
  } catch { return false; }
}

export function webUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !containsCredential(url) ? url : null;
  } catch {
    return null;
  }
}

export function browserArchive(tabs, groups, windows, capabilities, session, {includeExtensionTabs = false} = {}) {
  const capturedAt = now();
  return {
    format: ARCHIVE_FORMAT, version: VERSION, id: crypto.randomUUID(), capturedAt,
    source: {kind: 'browser', session, capabilities},
    windows: windows.map(w => ({id: w.id, type: w.type, focused: w.focused, state: w.state})),
    groups: groups.map(g => ({
      id: g.id, windowId: g.windowId, title: g.title ?? null, color: g.color ?? null,
      collapsed: g.collapsed ?? null,
    })),
    tabs: tabs.filter(t => !t.incognito && !catalogTab(t) && (includeExtensionTabs ||
        !t.url?.startsWith(globalThis.chrome?.runtime?.getURL('/') ?? 'chrome-extension://invalid/')))
      .sort((a, b) => a.windowId - b.windowId || a.index - b.index)
      .map(t => ({
        id: String(t.id), tabId: t.id, windowId: t.windowId, groupId: t.groupId ?? -1, index: t.index,
        ...(Number.isSafeInteger(t.groupId) ? {} : {groupUnknown:true}),
        ...(credentialUrl(t.url)||credentialUrl(t.pendingUrl)?
          {url:null,pendingUrl:null,title:null,omittedReason:'sign-in-link'}:
          {url:t.url??null,pendingUrl:t.pendingUrl??null,title:t.title??null}),
        pinned: t.pinned ?? null, discarded: t.discarded ?? null, frozen: t.frozen ?? null,
        active: t.active ?? null, capturedAt,
      })),
  };
}

export function importedArchive(kind, folders) {
  const id = crypto.randomUUID();
  const capturedAt = now();
  const groups = folders.map((folder, index) => ({
    id: index, windowId: 0, title: folder.name, color: null, collapsed: null, folderPath: folder.path ?? [],
  }));
  const tabs = folders.flatMap((folder, groupId) => folder.links.filter(link=>!aniListUrl(link.url)).map((link, index) => ({
    id: `${groupId}:${index}`, windowId: 0, groupId, index,
    ...(credentialUrl(link.url)?{url:null,title:null,omittedReason:'sign-in-link'}:{url:link.url,title:link.title??null}),
    pinned: null, discarded: null, capturedAt,
  })));
  return {format: ARCHIVE_FORMAT, version: VERSION, id, capturedAt, source: {kind}, windows: [{id: 0}], groups, tabs};
}

export function validateArchive(data) {
  const integer = Number.isSafeInteger;
  const nullableString = value => value == null || typeof value === 'string';
  const nullableBoolean = value => value == null || typeof value === 'boolean';
  const valid = data?.format === ARCHIVE_FORMAT && data.version === VERSION &&
    typeof data.id === 'string' && data.id && Number.isFinite(Date.parse(data.capturedAt)) &&
    ['browser', 'bookmarks', 'url-list'].includes(data.source?.kind) &&
    Array.isArray(data.windows) && data.windows.every(w => w && integer(w.id)) &&
    Array.isArray(data.groups) && data.groups.every(g => g && integer(g.id) && integer(g.windowId) &&
      nullableString(g.title) && nullableString(g.color) && nullableBoolean(g.collapsed)) &&
    Array.isArray(data.tabs) && data.tabs.every(t => t && typeof t.id === 'string' &&
      integer(t.windowId) && integer(t.groupId) && integer(t.index) && nullableString(t.url) &&
      nullableString(t.title) && nullableString(t.pendingUrl) && nullableBoolean(t.pinned) &&
      nullableBoolean(t.discarded) && (t.tabId === undefined || integer(t.tabId))) &&
    new Set(data.tabs.map(t => t.id)).size === data.tabs.length;
  if (!valid) throw new Error('This file is not a valid OmniList session archive (version 1).');
  return data;
}

function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])]));
}

export async function digest(data) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(ordered(data))));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

export function bookmarkFolders(nodes, only = '') {
  const folders = [];
  function walk(node, ancestors, selected) {
    if (!node.children) return;
    const path = node.title ? [...ancestors, node.title] : ancestors;
    const include = selected || !only || node.id === only;
    const links = node.children.filter(child => child.url).map(({title, url}) => ({title, url}));
    if (include && links.length) folders.push({name: node.title || 'Bookmarks', path, links});
    for (const child of node.children) walk(child, path, include);
  }
  for (const node of nodes) walk(node, [], false);
  return folders;
}
