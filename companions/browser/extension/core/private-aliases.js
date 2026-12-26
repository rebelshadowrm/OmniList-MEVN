import {describe,titleKey} from './adapters.js';
import {webUrl} from './archive.js';
import {privateRulesForAccount} from './account-scope.js';
import {hasReaderGrant} from './reader-access.js';
import {publicReadingText} from './reading-lookup.js';

const formats = new Map([
  ['https://mangak.io', {kind:'mangak',prefix:'',suffix:''}],
  ['https://en-thunderscans.com', {kind:'thunder',prefix:'/comics',suffix:'/'}],
]);
const slugPattern = /^[a-z0-9][a-z0-9_-]{0,179}$/i;
const LIMIT = 384 * 1024;
const CACHE_MAX = 64;
export const privateMetadataTtl = 30 * 60_000;
const TTL = privateMetadataTtl;
const statuses = new Set([401,403,429]);
const blocked = new Map(), cache = new Map();
let pending = false, loaded;
const sessionKey = 'privateAliasProbe';
export function loadPrivateAliasCache() {
  const storage = globalThis.chrome?.storage?.session;
  if (!storage) return Promise.resolve();
  loaded ??= storage.get(sessionKey).then(values => {
    const time = Date.now();
    const saved = values[sessionKey] ?? {};
    for (const [key,item] of (saved.cache ?? []).slice(-CACHE_MAX)) if (time-item.time < TTL) cache.set(key,item);
    for (const [origin,until] of (saved.blocked ?? [])) if (formats.has(origin) && until > time) blocked.set(origin,until);
  }).catch(() => {});
  return loaded;
}

async function storeSession() {
  await globalThis.chrome?.storage?.session?.set({[sessionKey]:{cache:[...cache],blocked:[...blocked]}}).catch(() => {});
}

export function privateAliasSources(entry, config, owner, {includeLinked=false} = {}) {
  if (entry?.kind !== 'reading' || !includeLinked && (entry.account?.mediaId || entry.account?.catalogLinkId ||
      entry.identities?.some(key => key.startsWith('catalog:')))) return [];
  const rules = privateRulesForAccount(config,owner), result = new Map();
  for (const ref of entry.references ?? []) {
    const url = webUrl(ref.url);
    if (!url) continue;
    const direct = formats.get(url.origin);
    const mapped = rules.find(rule => formats.has(rule.origin) && rule.alias?.origin === url.origin);
    if (!direct && !mapped) continue;
    // An older URL is eligible only when this account explicitly mapped it to the
    // current origin and the entry carries the corresponding recognized identity.
    const matched = describe(url.href,null,mapped && !direct ? [mapped] : rules,{allowAliases:!direct});
    if (!matched?.rule || !entry.identities?.includes(matched.key)) continue;
    const slug = matched.key.slice(matched.key.lastIndexOf(':')+1);
    if (!slugPattern.test(slug)) continue;
    const origin = direct ? url.origin : mapped.origin, format = direct ?? formats.get(origin);
    const prefix = format.prefix + '/' + slug;
    if (direct && (!url.pathname.startsWith(prefix) ||
        (url.pathname.length !== prefix.length && url.pathname.charAt(prefix.length) !== '/'))) continue;
    const landing = origin + prefix + format.suffix;
    if (result.size < 4 && (direct || !result.has(landing))) result.set(landing,
      {origin,url:landing,slug,kind:format.kind,...(!direct && {mapped:true})});
  }
  return [...result.values()];
}

function plainText(value) {
  const entities = {amp:'&',quot:'"',apos:"'",lt:'<',gt:'>',nbsp:' ',rsquo:'’',lsquo:'‘',mdash:'—',ndash:'–'};
  return value.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]+);/gi,(encoded,key) => {
    if (key[0] !== '#') return Object.hasOwn(entities,key) ? entities[key] : encoded;
    const n = key[1]?.toLowerCase() === 'x' ? Number.parseInt(key.slice(2),16) : Number(key.slice(1));
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '';
  }).replace(/\s+/gu,' ').trim();
}

export function extractPrivateAliases(html,source,entryTitle) {
  let raw, title = entryTitle, metadata;
  if (source.kind === 'mangak') {
    const script = /<script\b(?=[^>]*\bid\s*=\s*["']__NEXT_DATA__["'])[^>]*>([\s\S]*?)<\/script\s*>/i.exec(html);
    if (!script) return {status:'metadata-unavailable',aliases:[]};
    let data;
    try { data = JSON.parse(script[1]); } catch { return {status:'metadata-unavailable',aliases:[]}; }
    const series = data.props?.pageProps?.initialManga;
    const handle=source.id ? source.id+'-'+source.slug : source.slug;
    if (data.query?.slug!==handle || series?.slug && series.slug!==source.slug ||
        source.id && (series?.id!==source.id || series.slug!==source.slug ||
          series.url!=='/titles/'+handle || data.props.pageProps.mangaHsid && data.props.pageProps.mangaHsid!==source.id)) {
      return {status:'identity-mismatch',aliases:[]};
    }
    if (!series || series.isDeleted) return {status:'metadata-unavailable',aliases:[]};
    raw = [...(Array.isArray(series.altNames)?series.altNames.map(row=>typeof row==='string'?row:row?.name):[]),
      ...(typeof series.altName==='string'?series.altName.split(/[;|\r\n]+/u):[])];
    if (publicReadingText(series.name)) {
      const people=values=>Array.isArray(values)?values.map(item=>item?.name)
        .map(name=>publicReadingText(name,120)).filter(name=>name&&!/^(?:updating|none)$/iu.test(name)):[];
      const kinds={manga:'MANGA',manhwa:'MANHWA',manhua:'MANHUA'};
      const formatKinds=(Array.isArray(series.formats)?series.formats:[]).map(format=>kinds[format?.slug]).filter(Boolean);
      // Some pages only specify the comic medium in the MangaK genre taxonomy.
      const explicit=new Set(formatKinds.length?formatKinds:
        (Array.isArray(series.genres)?series.genres:[]).map(genre=>kinds[genre?.slug]).filter(Boolean));
      const formats=Array.isArray(series.formats)?series.formats.slice(0,20).map(item=>item?.slug??item?.name)
        .filter(value=>typeof value==='string'&&value.length<=60):[];
      const medium=explicit.size===1?[...explicit][0]:!explicit.size&&
        formats.some(format=>/^(?:web[- ]?comic|long[- ]?strip)$/iu.test(format))?'WEBCOMIC':null;
      metadata={title:series.name.trim(),...(source.id&&{seriesId:source.id,canonicalPath:series.url}),authors:people(series.authors),artists:people(series.artists),...(formats.length&&{formats}),
        ...(medium&&{kind:medium}),
        summary:typeof series.summary==='string'?series.summary.slice(0,5000):
          typeof series.description==='string'?series.description.slice(0,5000):''};
    } else if(!raw.length&&!Array.isArray(series.altNames))return {status:'metadata-unavailable',aliases:[]};
  } else if (source.kind === 'thunder') {
    const heading = /<h1\b(?=[^>]*\bclass\s*=\s*["'][^"']*\bentry-title\b)[^>]*>([^<]{1,500})<\/h1\s*>/i.exec(html);
    const field = /<div\b[^>]*\bclass\s*=\s*["']alternative["'][^>]*>([^<]{0,5000})<\/div\s*>/gi;
    if (!heading || heading[1].length > 250) return {status:'metadata-unavailable',aliases:[]};
    // Compare the source page's series heading to the requested URL rather than trusting other series widgets.
    title = plainText(heading[1]);
    if (titleKey(title).replaceAll(' ','-') !== titleKey(source.slug).replaceAll(' ','-')) {
      return {status:'identity-mismatch',aliases:[]};
    }
    const fields = [...html.matchAll(field)];
    if (!fields.length) return {status:'alias-absent',aliases:[]};
    if (fields.length !== 1) return {status:'metadata-unavailable',aliases:[]};
    raw = fields[0][1].split('|');
  } else return {status:'metadata-unavailable',aliases:[]};
  const seen = new Set(metadata?[titleKey(metadata.title)]:[titleKey(entryTitle),titleKey(title)]);
  const aliases = [];
  const mangaK=source.kind==='mangak';
  for (const item of mangaK?raw:raw.slice(0,60)) {
    if (typeof item !== 'string' || item.length > (mangaK?4096:400)) continue;
    const alias = plainText(item);
    const key = titleKey(alias);
    // Placeholder values and format labels seen in alternative-name fields are
    // not titles. Leave the primary name and phrases containing these words intact.
    if (mangaK && /^(?:none|manhwa|manhua|manga|webcomic)$/iu.test(alias)) continue;
    if (!key || key === 'updating' || alias.length > (mangaK?500:200) || /[<>\p{Cc}\p{Cf}]|:\/\/|www\./u.test(alias) || seen.has(key)) continue;
    seen.add(key);
    aliases.push(alias);
    if (!mangaK&&aliases.length===20) break;
  }
  return {status:aliases.length ? 'aliases' : 'alias-absent',aliases,...(metadata&&{metadata})};
}

export async function readPrivateAliasResponse(response,source,entryTitle,timing,raw) {
  if (!response.headers.get('content-type')?.toLowerCase().startsWith('text/html')) {
    void response.body?.cancel().catch(() => {});
    return {status:'metadata-unavailable',aliases:[]};
  }
  const reader = response.body?.getReader();
  if (!reader) return {status:'metadata-unavailable',aliases:[]};
  const decoder = new TextDecoder();
  const bodyStarted = timing && performance.now();
  let html = '', bytes = 0;
  for (;;) {
    const {done,value} = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > LIMIT) {
      void reader.cancel().catch(() => {});
      if (raw) raw.truncated=true;
      if (timing) timing.bodyMs=performance.now()-bodyStarted;
      return {status:'too-large',aliases:[]};
    }
    if (raw) raw.parts.push(value);
    html += decoder.decode(value,{stream:true});
  }
  if (timing) timing.bodyMs=performance.now()-bodyStarted;
  const parseStarted = timing && performance.now();
  const result=extractPrivateAliases(html+decoder.decode(),source,entryTitle);
  if (timing) timing.parseMs=performance.now()-parseStarted;
  return {...result,bytes};
}

export async function readPrivateAliasPage(source,entryTitle,fetcher = fetch) {
  try {
    const response = await fetcher(source.url,{method:'GET',credentials:'omit',redirect:'error',cache:'no-store',
      referrerPolicy:'no-referrer',signal:AbortSignal.timeout(7000)});
    if (!response.ok) {
      void response.body?.cancel().catch(()=>{});
      const retryAfter=response.headers.get('Retry-After');
      return {status:statuses.has(response.status) ? 'blocked' : 'http-error',http:response.status,aliases:[],
        ...(retryAfter!==null&&{retryAfter})};
    }
    return await readPrivateAliasResponse(response,source,entryTitle);
  } catch {
    return {status:'network-error',aliases:[]};
  }
}

const cacheKey = (owner,source,entryTitle) => JSON.stringify([owner ?? null,source.url,entryTitle]);
export function privateAliasCache(owner,source,entryTitle,now = Date.now()) {
  const key = cacheKey(owner,source,entryTitle), found = cache.get(key);
  if (found && now - found.time < TTL) return found.result;
  cache.delete(key);
  return null;
}

export async function rememberPrivateAliasMetadata(owner,probes) {
  if (!probes.length) return;
  await loadPrivateAliasCache();
  const now=Date.now();
  for (const {source,title,result,time} of probes) {
    if (!result.metadata || !Number.isFinite(time) || now-time>=TTL) continue;
    const key=cacheKey(owner,source,title);
    if ((cache.get(key)?.time??-Infinity)>=time) continue;
    cache.delete(key);
    if (cache.size>=CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(key,{time,result});
  }
  await storeSession();
}

export async function checkPrivateAliases(source, entryTitle, owner, {grant = hasReaderGrant, fetcher = fetch, now = Date.now()} = {}) {
  if (!await grant(source.origin)) return {status:'permission-needed',aliases:[]};
  await loadPrivateAliasCache();
  const result = privateAliasCache(owner,source,entryTitle,now);
  if (result) return {...result,cached:true};
  if ((blocked.get(source.origin) ?? -Infinity) > now) return {status:'blocked',aliases:[]};
  if (pending) return {status:'busy',aliases:[]};
  pending = true;
  try {
    const found = await readPrivateAliasPage(source,entryTitle,fetcher);
    if (found.status === 'blocked') blocked.set(source.origin,now+TTL);
    if (['aliases','alias-absent','metadata-unavailable','identity-mismatch','too-large','http-error','network-error'].includes(found.status)) {
      if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
      cache.set(cacheKey(owner,source,entryTitle),{time:now,result:found});
    }
    await storeSession();
    return found;
  } finally { pending = false; }
}
