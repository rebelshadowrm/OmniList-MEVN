import {aniListUrl,webUrl} from './archive.js';
import {f95Thread, itchProject, providerHost} from './game-source.js';

const reserved = new Set(['search', 'home', 'login', 'tags', 'genre', 'genres', 'latest', 'manga', 'bookmark', 'terms', 'privacy', 'contact', 'register', 'popular', 'list']);

const webtoonOrigin = 'https://www.webtoons.com';
const vizOrigin = 'https://www.viz.com';
export const isOfficialReader = origin => origin === webtoonOrigin || origin === vizOrigin;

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

function officialReading(provider, source, series, slug, chapter) {
  return {key:`reading:${provider}:${series}`,kind:'reading',title:slugTitle(slug),source,chapter,
    rule:{automaticCompletion:false}};
}

function describeWebtoon(url) {
  const path = /^\/[a-z]{2}\/[a-z0-9-]+\/([a-z0-9][a-z0-9-]*)(?:\/[a-z0-9-]+\/viewer|\/list)\/?$/i.exec(url.pathname);
  const number = key => {
    const values = url.searchParams.getAll(key);
    return values.length === 1 && /^[1-9]\d{0,11}$/.test(values[0]) ? values[0] : null;
  };
  const title = number('title_no');
  const viewer = /\/viewer\/?$/.test(url.pathname);
  const chapter = viewer ? number('episode_no') : null;
  if (!path || !title || (viewer && !chapter) || (!viewer && url.searchParams.has('episode_no'))) return null;
  const episodeSlug = viewer ? url.pathname.split('/').filter(Boolean).at(-2) : null;
  const display = /^(?:(?:s|season-)(\d+)-)?(?:episode|ep)-(\d+(?:\.\d+)?)(?:-|$)/i.exec(episodeSlug ?? '');
  return {...officialReading('webtoon','WEBTOON',title,path[1],chapter),sourceSeriesId:title,
    ...(chapter && {sourceEpisodeId:chapter,...(display && {displayChapter:display[2],
      ...(display[1] && {displaySeason:display[1]})})})};
}

export function describeOfficialReader(url) {
  if (url?.origin === webtoonOrigin) return describeWebtoon(url);
  if (url?.origin !== vizOrigin) return null;
  const series = /^\/shonenjump\/chapters\/([a-z0-9]+(?:-[a-z0-9]+)*)\/?$/.exec(url.pathname);
  if (series) return officialReading('viz','VIZ / Shonen Jump',series[1],series[1],null);
  const chapter = /^\/shonenjump\/([a-z0-9]+(?:-[a-z0-9]+)*)-chapter-([1-9]\d{0,7})\/chapter\/[1-9]\d{0,11}\/?$/.exec(url.pathname);
  return chapter ? officialReading('viz','VIZ / Shonen Jump',chapter[1],chapter[1],chapter[2]) : null;
}

export function normalizeRule(rule) {
  const host = hostName(String(rule.host ?? '').trim());
  const parsed = webUrl(`https://${host}/`);
  if (aniListUrl(parsed)) throw new Error('AniList is a catalog. Choose a reader website for chapter tracking.');
  if (!parsed || parsed.host !== host || !/^[a-z0-9.-]+(?::\d+)?$/.test(host)) throw new Error('Enter an exact host, with an optional port.');
  const path = String(rule.path ?? '').trim();
  if (!path.startsWith('^/') || !path.endsWith('$') || path.length > 500) throw new Error('Enter an anchored path pattern such as ^/series/([^/]+)(?:/([^/]+))?$.');
  new RegExp(path);
  const origin = rule.origin;
  if (origin && (webUrl(origin)?.origin !== origin || hostName(new URL(origin).host) !== host)) {
    throw new Error('The rule needs an exact HTTP or HTTPS reader origin.');
  }
  return {
    host, path, source: String(rule.source || host).trim(), kind: 'reading',
    ...(origin && {origin}),
    titleSelector: String(rule.titleSelector ?? '').trim(), chapterSelector: String(rule.chapterSelector ?? '').trim(),
    endSelector: String(rule.endSelector ?? '').trim(), trackPosition: Boolean(rule.trackPosition),
  };
}

export function describe(rawUrl, pageTitle, personalRules = [], {allowAliases = true} = {}) {
  const url = webUrl(rawUrl);
  if (!url||aniListUrl(url)) return null;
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
  const hostname = hostName(url.hostname);
  const personal = personalRules.find(r => r.origin === url.origin) ??
    personalRules.find(r => !r.origin && r.host === host) ?? personalRules.find(r => !r.origin && r.host === hostname);
  const aliased = allowAliases && !personal && personalRules.find(r => r.alias?.origin === url.origin);
  const rule = personal || aliased;
  if (!rule) return describeOfficialReader(url);
  if (url.pathname.length > 2048) return null;
  const match = new RegExp(personal ? rule.path : rule.alias.path, 'i').exec(url.pathname);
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

function parseChapter(value) {
  const match = /^(?:(?:s|season)[ -]?(\d+)[ :/_-]+)?(?:(?:ch(?:apter)?)[ ._-]*)?(\d+(?:\.\d+)?)(?:(?:[- _]*(?:part|pt)[- _]*)(\d+)|([a-z]))?$/i.exec(value);
  if (!match) return null;
  return [match[1] ? Number(match[1]) : null, Number(match[2]), match[3] ? 'part' : match[4] ? 'letter' : '', match[3] ? Number(match[3]) : match[4]?.toLowerCase() ?? 0];
}

export const chapterNumber = value => parseChapter(value)?.[1] ?? null;
