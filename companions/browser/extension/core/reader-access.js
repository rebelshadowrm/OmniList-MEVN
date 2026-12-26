import {aniListUrl,webUrl} from './archive.js';

export const readerPattern = origin => origin + '/*';
export const supportedReaderHost = url => url && !aniListUrl(url) && /^[a-z0-9.-]+$/.test(url.hostname);

export function advancedReaderUrl(value) {
  const url = webUrl(value.includes('://') ? value : 'https://' + value);
  if (!supportedReaderHost(url)) throw new Error('Enter a full HTTP or HTTPS reader URL, or an exact host.');
  return url;
}

export function readerOrigins(config) {
  const origins = new Set((config?.trackOrigins ?? []).filter(origin => {
    const url = webUrl(origin);
    return supportedReaderHost(url) && url.origin === origin;
  }));
  // Older versions stored bare hosts and could grant the www variant separately.
  // Probe each exact scope. A stored host alone never grants access.
  for (const host of config?.trackHosts ?? []) {
    if (typeof host !== 'string' || !/^[a-z0-9.-]+$/.test(host)) continue;
    const hosts = /^[a-z].*\.[a-z]+$/.test(host) && !host.startsWith('www.') ? [host,'www.' + host] : [host];
    for (const name of hosts) {
      origins.add('https://' + name);
      origins.add('http://' + name);
    }
  }
  return [...origins].filter(origin => !aniListUrl(origin)&&!config?.excludedTrackOrigins?.includes(origin));
}

export const hasReaderGrant = origin => chrome.permissions.contains({origins:[readerPattern(origin)]});

export async function grantedReaderOrigins(config) {
  const origins = readerOrigins(config);
  const allowed = await Promise.all(origins.map(hasReaderGrant));
  return origins.filter((_origin,index) => allowed[index]);
}

export async function canReadUrl(config, rawUrl) {
  const url = webUrl(rawUrl);
  if (!supportedReaderHost(url)) return false;
  const base = url.protocol + '//' + url.hostname;
  const origins = readerOrigins(config);
  const scope = origins.includes(url.origin) ? url.origin : origins.includes(base) ? base : null;
  return scope !== null && await hasReaderGrant(scope);
}
