import {webUrl} from './archive.js';
import {hasReaderGrant} from './reader-access.js';
import {readPrivateAliasResponse} from './private-aliases.js';

export const mangaK = 'https://mangak.io';
export const mangaBuddy = 'https://mangabuddy.com';
export const legacyReader=origin=>origin===mangaBuddy||origin==='https://www.mangabuddy.com';
const slug = '[a-z0-9][a-z0-9_-]{0,179}';
const landing = new RegExp('^/('+slug+')/?$', 'i');
// The site redirects a short series handle to /titles/<case-sensitive ID>-<slug>.
// These landing pages are distinct from chapter URLs, which include a second ID.
const titlePage = new RegExp('^/titles/([A-Za-z0-9]{8})-('+slug+')/?$', 'i');
function metadataRoute(url) {
  if (url?.origin!==mangaK || url.username || url.password || url.search || url.hash) return null;
  const tagged=titlePage.exec(url.pathname);
  if (tagged) return {id:tagged[1],slug:tagged[2]};
  const plain=landing.exec(url.pathname);
  return plain&&!reservedPages.test(plain[1]) ? {slug:plain[1]} : null;
}
const capture = new RegExp('^/('+slug+')(?:/((?:vol-[0-9]+-)?(?:chapter-|ch-|extra-)[a-z0-9._-]+))?/?$', 'i');
const redirectStatuses = [301,302,303,307,308];
const evidenceHeaders=new Set(['content-type','content-length','location','retry-after','etag','last-modified']);

// Recognize current MangaK addresses even when a saved rule was made on
// a short, pre-redirect chapter URL. Keep both opaque IDs case-sensitive.
const taggedChapter=/^\/titles\/([a-z0-9]{8}-([a-z0-9][a-z0-9_-]{0,170}))\/([a-z0-9]{8}-(?:vol-\d+-)?(?:chapter-|ch-|extra-)([a-z0-9._-]+))\/?$/i;
const reservedPages=/^(?:login|logout|home|settings|account|profile|history|bookmarks?|favorites?|notifications|updates|library|search|popular|terms|privacy|contact|register|tags?|genres?|latest|manga|titles|categories|ranking|list|about|help|random|new|completed|recent|sign-in|sign-up|reset-password)$/i;
export function mangaKPage(url) {
  if (url?.origin!==mangaK||url.username||url.password||url.hash||url.search) return;
  const tagged=taggedChapter.exec(url.pathname);
  if (tagged) return {series:tagged[1],slug:tagged[2],chapter:tagged[3],display:tagged[4],
    root:mangaK+'/titles/'+tagged[1],pattern:'^/titles/([^/]+)/([^/]+)/?$'};
  const series=titlePage.exec(url.pathname);
  if (series&&series[2].length<=171) return {series:series[1]+'-'+series[2],slug:series[2],root:url.href};
  const simple=/^\/(manga\/)?([a-z0-9][a-z0-9_-]{0,179})(?:\/((?:vol-\d+-)?(?:chapter-|ch-|extra-)([a-z0-9._-]+)))?\/?$/i.exec(url.pathname);
  if (!simple||reservedPages.test(simple[2])) return;
  return {series:simple[2],slug:simple[2],root:mangaK+'/'+(simple[1]??'')+simple[2],
    chapter:simple[3],display:simple[4]};
}

export function chapterLabel(url,chapter) {
  const page=mangaKPage(webUrl(url));
  if (!page?.display||![page.chapter,page.display].includes(chapter)) return chapter;
  const label=page.display;
  if (/^extra-/i.test(page.chapter)) return 'Extra '+label;
  // The suffix belongs to the URL, not to the chapter number. Keep ranges
  // and decimal tokens distinguishable, and never change the stored route.
  return label.match(/^\d+(?:[.-]\d+)?(?=-[a-z]|$)/i)?.[0]??label;
}

export function mangaKLocator(url) {
  const legacy=legacyReader(url.origin);
  const match = capture.exec(legacy?url.pathname.replace(/^\/manga\//u,'/'):url.pathname);
  if ((!legacy&&url.origin!==mangaK)||!match||reservedPages.test(match[1])) return null;
  return {root:mangaK+'/'+match[1], legacy};
}

export function describeMangaKCapture(url,title) {
  if (!url || !mangaKLocator(url)) return null;
  const [,series,chapter]=capture.exec(legacyReader(url.origin)?url.pathname.replace(/^\/manga\//u,'/'):url.pathname);
  return {kind:'reading',source:url.hostname,sourceSeriesId:series,
    key:'reading:'+url.hostname+':'+series.toLowerCase(),chapter:chapter??null,
    title:typeof title==='string'&&title.trim()?title.trim():'MangaK series',
    rule:{path:'^/([^/]+)(?:/([^/]+))?/?$'}};
}

export function mangaKResume(original, root) {
  const url = webUrl(original), destination = webUrl(root);
  // A current /manga/ or /titles/ chapter can already be on the exact
  // requested series. Never rewrite its opaque IDs or map across roots.
  const direct=mangaKPage(url);
  if (direct?.chapter&&direct.root===root&&url.href===original) return original;
  if (!url || !mangaKLocator(url) || destination?.origin!==mangaK || !landing.test(destination.pathname) ||
      destination.search || destination.hash) return null;
  if (legacyReader(url.origin)) url.pathname=url.pathname.replace(/^\/manga\//u,'/');
  url.hostname = destination.hostname;
  url.pathname = destination.pathname.replace(/\/$/u,'')+url.pathname.replace(/^\/[^/]+/u,'');
  return url.href;
}

// Only a redirect from the reader itself can move a legacy handle to another
// series. Require the final page's own metadata before using the new handle.
export async function resolveMangaKSeries(root,read=captureMangaKRoot) {
  const seen=new Set();
  while (seen.size<4&&!seen.has(root)) {
    const route=metadataRoute(webUrl(root));
    if (!route) return {status:'unsafe-redirect'};
    seen.add(root);
    const result=await read(root,{});
    if (result.status==='redirect') {root=result.root;continue;}
    if (result.status!=='resolved') return result;
    if (result.root!==mangaK+'/'+route.slug||!result.evidence?.metadata?.title||
        !metadataRoute(webUrl(result.root))) return {status:'metadata-unavailable'};
    return result;
  }
  return {status:'redirect-loop'};
}

// Chromium hides Location on manual redirects. Observe only this worker's exact
// GET request and validate the next URL before making another request.
export async function captureMangaKRoot(root,timing,receipt) {
  const url = webUrl(root);
  const route=metadataRoute(url);
  if (!route) return {status:'invalid-root'};
  if (!await hasReaderGrant(mangaK) || !chrome.webRequest?.onHeadersReceived) return {status:'permission-needed'};
  const headers = chrome.webRequest.onHeadersReceived;
  const initiator = chrome.runtime.getURL('').replace(/\/$/u,'');
  let received;
  const location = new Promise(resolve => { received=resolve; });
  const observe = event => {
    if (event.url===root && event.method==='GET' && event.tabId===-1 && event.initiator===initiator) {
      if (receipt) {
        receipt.status=event.statusCode;
        receipt.headers=event.responseHeaders?.filter(header=>evidenceHeaders.has(header.name.toLowerCase()))
          .map(({name,value})=>[name.toLowerCase(),value])??[];
      }
      received(redirectStatuses.includes(event.statusCode) ?
        event.responseHeaders?.find(header=>header.name.toLowerCase()==='location')?.value : null);
    }
  };
  headers.addListener(observe,{urls:[mangaK+'/*'],types:['xmlhttprequest']},['responseHeaders']);
  const signal=AbortSignal.timeout(7000);
  try {
    const started=timing && performance.now();
    if (timing) timing.requestStartedAt=Date.now();
    const response = await fetch(root,{method:'GET',redirect:'manual',credentials:'omit',referrerPolicy:'no-referrer',
      cache:'no-store',signal});
    if (timing) timing.headersMs=performance.now()-started;
    if (receipt) {
      receipt.status??=response.status;
      receipt.headers??=[...response.headers].filter(([name])=>evidenceHeaders.has(name));
      if (response.type==='opaqueredirect') receipt.opaqueBody=true;
    }
    if (receipt&&response.headers.get('X-OmniList-Replay-Miss')==='1') {
      void response.body?.cancel().catch(()=>{});
      return {status:'missing-replay-evidence'};
    }
    if (!response.ok) {
      if (receipt && response.body) {
        const reader=response.body.getReader();
        let size=0;
        for (;;) {
          const {done,value}=await reader.read();
          if (done) break;
          size+=value.length;
          if (size>384*1024) {
            receipt.truncated=true;
            void reader.cancel().catch(()=>{});
            break;
          }
          receipt.parts.push(value);
        }
      } else void response.body?.cancel().catch(()=>{});
    }
    if ([401,403,429,503].includes(response.status)) return {status:'blocked',retryAfter:response.headers.get('Retry-After'),
      ...(timing&&{http:response.status})};
    if (response.type==='opaqueredirect' || redirectStatuses.includes(response.status)) {
      let timer;
      const raw = response.headers.get('Location') ?? await Promise.race([
        location,new Promise(resolve=>{timer=setTimeout(resolve,250);}),
      ]).finally(()=>clearTimeout(timer));
      if (!raw) return {status:'opaque-redirect'};
      const next = webUrl(new URL(raw,root).href);
      if (!metadataRoute(next)) return {status:'unsafe-redirect'};
      return {status:'redirect',root:next.href};
    }
    if (!response.ok) return {status:'unavailable'};
    // Keep the validated short handle. Never manufacture a chapter ID.
    const {slug}=route;
    const result=await readPrivateAliasResponse(response,{kind:'mangak',...route},undefined,timing,receipt);
    return result.metadata ? {status:'resolved',root:mangaK+'/'+slug,evidence:result} :
      {status:['aliases','alias-absent'].includes(result.status)?'metadata-unavailable':result.status};
  } catch (error) {
    return {status:timing&&(signal.aborted||error?.name==='TimeoutError')?'timeout':'network-error'};
  } finally {
    headers.removeListener(observe);
  }
}
