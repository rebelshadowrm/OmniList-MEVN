const f95Hosts = new Set(['f95zone.to', 'f95zone.com', 'f95zone.ninja']);
const itchReserved = new Set(['about', 'browse', 'collections', 'community', 'dashboard', 'devlog', 'docs', 'feed', 'games', 'jam', 'jams',
  'login', 'manage', 'my-games', 'posts', 'profile', 'search', 'support', 'tools', 'updates', 'uploads']);
const slug = '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?';
const itchIdentity = new RegExp('^(' + slug + ')/(' + slug + ')$');
const itchHost = new RegExp('^(' + slug + ')\\.itch\\.io$');
const projectPath = new RegExp('^/(' + slug + ')/?$');

export const providerHost = url => {
  const host = url?.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '') ?? '';
  if (f95Hosts.has(host)) return 'F95';
  return host === 'itch.io' || host.endsWith('.itch.io') ? 'ITCHIO' : null;
};

export function f95Thread(url) {
  if (providerHost(url) !== 'F95' || url.port || url.username || url.password ||
      !['http:','https:'].includes(url.protocol)) return null;
  const match = /^\/threads\/(?:([^/]+)\.)?(\d+)(?:\/|$)/.exec(url.pathname);
  if (!match) return null;
  // A query, embedded login, escaped path separator or second thread path
  // is not title evidence. Only parse an unambiguous XenForo thread path.
  let slug;
  try { slug=decodeURIComponent(match[1]??''); } catch { return null; }
  if (match[1]&&(!slug.trim()||/^\.+$|[\/\\?#@:%\p{Cc}\p{Cf}]/u.test(slug))||
      /\/threads\//i.test(url.pathname.slice(1))) return null;
  const id = match[2].replace(/^0+/, '');
  return /^[1-9]\d{0,14}$/.test(id) ? {id, slug:match[1]} : null;
}

export function itchProject(url) {
  if (url.port) return null;
  const host = itchHost.exec(url.hostname.toLowerCase());
  const path = projectPath.exec(url.pathname.toLowerCase());
  if (!host || !path || itchReserved.has(path[1])) return null;
  return {id:host[1] + '/' + path[1], creator:host[1], slug:path[1]};
}

export function discoverySource(key) {
  const f95 = /^game:f95:([1-9]\d{0,14})$/.exec(key);
  if (f95) return {provider:'F95', externalId:f95[1]};
  const itch = /^game:itch:(.+)$/.exec(key);
  if (itch && itchIdentity.test(itch[1])) return {provider:'ITCHIO', externalId:itch[1]};
  return null;
}

export function sourceKey(provider, id) {
  if (typeof id !== 'string') return null;
  if (provider === 'F95' && /^[1-9]\d{0,14}$/.test(id)) return 'game:f95:' + id;
  if (provider === 'ITCHIO' && itchIdentity.test(id)) return 'game:itch:' + id;
  return null;
}
