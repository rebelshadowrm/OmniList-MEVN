import {webUrl} from './archive.js';
import {hasReaderGrant} from './reader-access.js';
import {readPrivateAliasResponse} from './private-aliases.js';

export const mangaK = 'https://mangak.io';
export const mangaBuddy = 'https://mangabuddy.com';
const slug = '[a-z0-9][a-z0-9_-]{0,179}';
const landing = new RegExp('^/('+slug+')/?$', 'i');
const capture = new RegExp('^/('+slug+')(?:/((?:vol-[0-9]+-)?(?:chapter-|ch-|extra-)[a-z0-9._-]+))?/?$', 'i');
const redirectStatuses = [301,302,303,307,308];

export function mangaKLocator(url) {
  const match = capture.exec(url.pathname);
  if (![mangaK,mangaBuddy].includes(url.origin) || !match) return null;
  return {root:mangaK+'/'+match[1], legacy:url.origin===mangaBuddy};
}

export function mangaKResume(original, root) {
  const url = webUrl(original), destination = webUrl(root);
  if (!url || !mangaKLocator(url) || destination?.origin!==mangaK || !landing.test(destination.pathname) ||
      destination.search || destination.hash) return null;
  url.hostname = destination.hostname;
  url.pathname = destination.pathname.replace(/\/$/u,'')+url.pathname.replace(/^\/[^/]+/u,'');
  return url.href;
}

// Chromium hides Location on manual redirects. Observe only this worker's exact
// GET request and validate the next URL before making another request.
export async function captureMangaKRoot(root,timing) {
  const url = webUrl(root);
  if (!url || url.origin!==mangaK || !landing.test(url.pathname) || url.search || url.hash) return {status:'invalid-root'};
  if (!await hasReaderGrant(mangaK) || !chrome.webRequest?.onHeadersReceived) return {status:'permission-needed'};
  const headers = chrome.webRequest.onHeadersReceived;
  const initiator = chrome.runtime.getURL('').replace(/\/$/u,'');
  let received;
  const location = new Promise(resolve => { received=resolve; });
  const observe = event => {
    if (event.url===root && event.method==='GET' && event.tabId===-1 && event.initiator===initiator) {
      received(redirectStatuses.includes(event.statusCode) ?
        event.responseHeaders?.find(header=>header.name.toLowerCase()==='location')?.value : null);
    }
  };
  headers.addListener(observe,{urls:[mangaK+'/*'],types:['xmlhttprequest']},['responseHeaders']);
  const signal=AbortSignal.timeout(7000);
  try {
    const started=timing && performance.now();
    const response = await fetch(root,{method:'GET',redirect:'manual',credentials:'omit',referrerPolicy:'no-referrer',
      cache:'no-store',signal});
    if (timing) timing.headersMs=performance.now()-started;
    if (!response.ok) void response.body?.cancel().catch(()=>{});
    if ([401,403,429,503].includes(response.status)) return {status:'blocked',retryAfter:response.headers.get('Retry-After'),
      ...(timing&&{http:response.status})};
    if (response.type==='opaqueredirect' || redirectStatuses.includes(response.status)) {
      let timer;
      const raw = response.headers.get('Location') ?? await Promise.race([
        location,new Promise(resolve=>{timer=setTimeout(resolve,250);}),
      ]).finally(()=>clearTimeout(timer));
      if (!raw) return {status:'opaque-redirect'};
      const next = webUrl(new URL(raw,root).href);
      if (next?.origin!==mangaK || next.search || next.hash || !landing.test(next.pathname)) return {status:'unsafe-redirect'};
      return {status:'redirect',root:next.href};
    }
    if (!response.ok) return {status:'unavailable'};
    const slug=landing.exec(url.pathname)[1];
    const result=await readPrivateAliasResponse(response,{kind:'mangak',slug},undefined,timing);
    return result.metadata ? {status:'resolved',root:mangaK+'/'+slug,evidence:result} :
      {status:['aliases','alias-absent'].includes(result.status)?'metadata-unavailable':result.status};
  } catch (error) {
    return {status:timing&&(signal.aborted||error?.name==='TimeoutError')?'timeout':'network-error'};
  } finally {
    headers.removeListener(observe);
  }
}
