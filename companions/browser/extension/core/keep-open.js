import {f95Thread, providerHost} from './game-source.js';
import {webUrl} from './archive.js';

const labelKey = value => value.normalize('NFKC').toLowerCase().replace(/[^\p{Letter}\p{Number}]+/gu, ' ').trim();
const builtInLabel = /(?:^| )latest (?:games|updates)(?: |$)/;

export function normalizeProtection(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Keep-open settings are invalid.');
  const list = (items, transform) => {
    if (!Array.isArray(items) || items.length > 100 || items.some(item => typeof item !== 'string' || item.length > 2048)) {
      throw new Error('Enter up to 100 valid keep-open rules per field.');
    }
    return [...new Set(items.map(item => transform(item.trim())).filter(Boolean))];
  };
  return {
    labels: list(value.labels === undefined ? [] : value.labels, label => {
      if (label && !labelKey(label)) throw new Error('Keep-open names need letters or numbers.');
      return label;
    }),
    urls: list(value.urls === undefined ? [] : value.urls, text => {
      if (!text) return '';
      const url = webUrl(text);
      if (!url || url.hash) throw new Error('Enter complete HTTP(S) keep-open URLs without fragments.');
      return url.href;
    }),
  };
}

export function protectionPolicy(value) {
  try {
    const rules = normalizeProtection(value);
    return {labels:new Set(rules.labels.map(labelKey)), urls:rules.urls.map(webUrl)};
  } catch {
    return null;
  }
}

export const groupKey = (windowId, groupId) => windowId + ':' + groupId;
export function indexGroups(groups) {
  const index=new Map();
  for (const group of groups) {
    const key=groupKey(group.windowId,group.id);
    // Ambiguous or duplicated stack labels cannot replace a protected name.
    index.set(key,index.has(key)?null:group);
  }
  return index;
}

export function keepOpenReason(tab, groups, policy) {
  if (!policy) return 'Keep-open settings could not be verified.';
  if (tab?.groupUnknown || !Number.isSafeInteger(tab?.groupId) || tab.groupId < -1) return 'The tab’s stack membership could not be verified.';
  const group = tab.groupId >= 0 ? groups.get(groupKey(tab.windowId, tab.groupId)) : null;
  if (tab.groupId >= 0 && typeof group?.title !== 'string') return 'The stack name could not be verified.';
  if (typeof tab.title !== 'string' || !tab.title.trim()) return 'The page title could not be verified.';
  const labels = [tab.title, group?.title].filter(value => typeof value === 'string').map(labelKey);
  if (labels.some(label => builtInLabel.test(label) || policy.labels.has(label))) return 'Kept open by its page or stack name.';
  const url = webUrl(tab.url);
  if (!url) return 'The tab’s URL could not be verified.';
  if (providerHost(url) === 'F95' && !f95Thread(url)) {
    return 'F95 listings and unclassified F95 pages are kept open.';
  }
  if (policy.urls.some(rule => rule.origin === url.origin &&
      (!rule.search || rule.search === url.search) &&
      (rule.pathname === url.pathname || url.pathname.startsWith(rule.pathname.replace(/\/$/, '') + '/')))) {
    return 'Kept open by a configured URL rule.';
  }
  return null;
}
