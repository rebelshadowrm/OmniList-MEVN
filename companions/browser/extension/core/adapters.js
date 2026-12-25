import {webUrl} from './archive.js';
import {f95Thread, itchProject, providerHost} from './game-source.js';

const rules = [
  ...[['mangak.io','MangaKO'],['mangabuddy.com','MangaBuddy']].map(([host,source]) =>
    ({host,path:'^/([^/]+)(?:/(?:chapter|ch)[-_]([^/]+))?/?$',source,kind:'reading'})),
  {host: 'asuracomic.net', path: '^/series/([^/]+)(?:/chapter/([^/]+))?/?$', source: 'Asura', kind: 'reading'},
];
const reserved = new Set(['search', 'home', 'login', 'tags', 'genre', 'genres', 'latest', 'manga', 'bookmark', 'terms', 'privacy', 'contact', 'register', 'popular', 'list']);

export function hostName(host) {
  return host.toLowerCase().replace(/^www\./, '');
}

export function titleKey(value) {
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{Letter}\p{Number}]+/gu, ' ').trim();
}

function slugTitle(slug) {
  try { slug = decodeURIComponent(slug); } catch { /* Keep the original slug. */ }
  return slug.replace(/[-_]+/g, ' ').replace(/(^|\s)\p{Letter}/gu, letter => letter.toUpperCase()).trim();
}

export function normalizeRule(rule) {
  const host = hostName(String(rule.host ?? '').trim());
  const parsed = webUrl(`https://${host}/`);
  if (!parsed || parsed.host !== host || !/^[a-z0-9.-]+(?::\d+)?$/.test(host)) throw new Error('Enter an exact host, with an optional port.');
  const path = String(rule.path ?? '').trim();
  if (!path.startsWith('^/') || !path.endsWith('$') || path.length > 500) throw new Error('Enter an anchored path pattern such as ^/series/([^/]+)(?:/([^/]+))?$.');
  new RegExp(path);
  return {
    host, path, source: String(rule.source || host).trim(), kind: 'reading',
    titleSelector: String(rule.titleSelector ?? '').trim(), chapterSelector: String(rule.chapterSelector ?? '').trim(),
    endSelector: String(rule.endSelector ?? '').trim(), trackPosition: Boolean(rule.trackPosition),
  };
}

export function describe(rawUrl, pageTitle, personalRules = []) {
  const url = webUrl(rawUrl);
  if (!url) return null;
  const host = hostName(url.host);
  const provider = providerHost(url);
  if (provider === 'F95') {
    const match = f95Thread(url);
    if (match) return {key: `game:f95:${match.id}`, kind: 'game', source: 'F95', externalId: match.id, title: match.slug ? slugTitle(match.slug) : `F95 thread ${match.id}`, chapter: null};
    return null;
  }
  if (provider === 'ITCHIO') {
    const match = itchProject(url);
    if (match) return {key:`game:itch:${match.id}`, kind:'game', source:'ITCHIO', externalId:match.id, developer:match.creator, title:slugTitle(match.slug), chapter:null};
    return null;
  }
  if (host === 'anilist.co') {
    const match = /^\/manga\/(\d+)(?:\/([^/]+))?\/?$/.exec(url.pathname);
    if (match) return {key: `catalog:ANILIST:MANGA:${match[1]}`, kind: 'reading', source: 'AniList', title: match[2] ? slugTitle(match[2]) : pageTitle || `AniList manga ${match[1]}`, chapter: null};
  }
  const hostname = hostName(url.hostname);
  const personal = personalRules.find(r => r.host === host) ?? personalRules.find(r => r.host === hostname);
  const rule = personal ?? rules.find(r => r.host === host || r.hosts?.includes(host));
  if (!rule || url.pathname.length > 2048) return null;
  const buddy = !personal && ['mangak.io','mangabuddy.com'].includes(rule.host);
  const match = (buddy && (/^\/manga\/([^/]+)(?:\/(?:chapter|ch)[-_]([^/]+))?\/?$/i.exec(url.pathname) ??
    /^\/chapter\/(.+?)-chapter-([^/]+)\/?$/i.exec(url.pathname))) || new RegExp(rule.path, 'i').exec(url.pathname);
  if (!match?.[1] || reserved.has(match[1].toLowerCase())) return null;
  let chapter = match[2] ?? null;
  try { if (chapter) chapter = decodeURIComponent(chapter); } catch { /* Keep the original chapter identifier. */ }
  return {key: `reading:${rule.host}:${match[1].toLowerCase()}`, kind: rule.kind, source: rule.source, title: slugTitle(match[1]), chapter, rule};
}

export function compareChapters(left, right) {
  if (left === right) return 0;
  const parse = value => {
    const match = /^(?:(?:s|season)[ -]?(\d+)[ :/_-]+)?(?:(?:ch(?:apter)?)[ ._-]*)?(\d+(?:\.\d+)?)(?:(?:[- _]*(?:part|pt)[- _]*)(\d+)|([a-z]))?$/i.exec(value);
    if (!match) return null;
    return [match[1] ? Number(match[1]) : null, Number(match[2]), match[3] ? 'part' : match[4] ? 'letter' : '', match[3] ? Number(match[3]) : match[4]?.toLowerCase() ?? 0];
  };
  const a = parse(left), b = parse(right);
  if (!a || !b || (a[0] === null) !== (b[0] === null)) return null;
  if (a[0] !== b[0]) return Math.sign(a[0] - b[0]);
  if (a[1] !== b[1]) return Math.sign(a[1] - b[1]);
  if (a[2] !== b[2]) return null;
  return a[3] === b[3] ? 0 : a[3] > b[3] ? 1 : -1;
}
