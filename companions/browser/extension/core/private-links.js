import {webUrl} from './archive.js';
import {f95Thread} from './game-source.js';

// A private return link must remain safe to store, export and open later.
export function privateLink(value) {
  if (typeof value!=='string'||!/^https?:\/\/[^/]/i.test(value)||value.length>2048||/[\s\\\p{Cc}\p{Cf}]/u.test(value)) return null;
  const url=webUrl(value);
  let decoded;
  try { decoded=decodeURIComponent(value); } catch { return null; }
  if (/[\p{Cc}\p{Cf}\\]|(?:^|[\s?&#;])(?:token|auth(?:orization)?|access[_-]?token|refresh[_-]?token|key|password|cookie|session(?:id)?|secret|sig(?:nature)?|x-amz-[a-z-]+|api[_-]?key|expires?|omnilist-code|_xfToken|_xfRedirect|redirect(?:_uri)?|download)\s*[:=]/iu.test(decoded)) return null;
  if (!url||url.port||!url.hostname.includes('.')||/^(?:\d+\.){3}\d+$/.test(url.hostname)||
      /(?:^|\.)(?:local|localhost|internal|home|lan|mega\.nz|mediafire\.com|pixeldrain\.com|gofile\.io)\.?$/i.test(url.hostname)) return null;
  const names=[...url.searchParams.keys(),...new URLSearchParams(url.hash.slice(1)).keys()];
  if (names.some(name=>/(?:token|auth|secret|signature|credential|password|passwd|api.?key|cookie|session|nonce|expires?|^code$|^key$|^sig$|redirect|^url$|^next$)/i.test(name))||
      /(?:^|\/)(?:download|mirror|login|logout|sign[-_]?in|oauth|auth|redirect|reset-password|attachments?)(?:s)?(?:[/.?#]|$)/i.test(decoded)||
      /\.(?:zip|rar|7z|exe|dmg|apk|torrent)$/i.test(url.pathname)) return null;
  return url;
}

// A numeric thread identifies a game. It does not make a post, a specific page,
// or an unfamiliar query interchangeable with the thread's first page.
export function f95Visit(value) {
  const url=privateLink(value), thread=url&&f95Thread(url);
  if (!thread||url.pathname.length>470||url.hostname.endsWith('.')) return null;
  const tail=url.pathname.replace(/^\/threads\/[^/]+\/?/,'').replace(/\/$/,'');
  if (tail&&!/^(?:page-\d+|post-\d+)$/i.test(tail)) return null;
  const positions=new Map();
  const consistent=(name,item)=>{
    const key=name.toLowerCase();
    if (positions.has(key)&&positions.get(key)!==item) return false;
    positions.set(key,item);
    return true;
  };
  if (tail) consistent(...tail.split('-'));
  const params=[];
  for (const [name,item] of url.searchParams) {
    if (/^(?:ref|utm_[a-z_]+)$/i.test(name)&&/^[\w.~-]{1,100}$/.test(item)) continue;
    if (!(/^(?:page|post|reader)$/i.test(name)&&/^[0-9]{1,16}$/.test(item))&&
        !(name==='view'&&item==='posts')) return null;
    if (!consistent(name,item)) return null;
    params.push([name,item]);
  }
  if (url.hash&&(!/^#post-\d+$/i.test(url.hash)||!consistent('post',url.hash.slice(6)))) return null;
  return {...thread,group:JSON.stringify([thread.id,tail,params,url.hash]),deep:Boolean(tail||params.length||url.hash)};
}

export function exactReturnLinks(row) {
  const links=row?.details?.links;
  if (row?.provider!=='F95'||row?.returnUrl!=='https://f95zone.to/threads/'+row.externalId+'/'||
      !Array.isArray(links)||links.length>50) return [];
  return links.filter(link=>f95Visit(link)?.id===row.externalId);
}

const cleanText=(value,limit)=>typeof value==='string'&&!/[:][/\\]|\\|(?:^|\s)(?:[a-z]:|~|\.\.?)?\/\S|(?:^|\s)[\w.-]+\/[\w.-]+\/[\w.-]+|(?:file|https?|ftp|data):|www\.|@\w|Bearer\s+|(?:token|authorization|cookie|password|session(?:id)?|signature|api[_-]?key|secret)\s*[:=]/i.test(value)
  ?value.replace(/[\p{Cc}\p{Cf}]/gu,' ').replace(/\s+/g,' ').trim().slice(0,limit):'';

export function gameDetails(record,tabs,capturedAt) {
  const externalId=record.sources[0].externalId;
  const links=[...new Set(tabs.map(tab=>tab.url))];
  if (!links.length||links.length>50||links.some(link=>f95Visit(link)?.id!==externalId)) {
    throw new Error('Select up to 50 verified return links per thread. Special links stay in the archive.');
  }
  const versions=new Set(), names=new Set(), developers=new Set();
  for (const tab of tabs) {
    const title=cleanText(tab.title,400).replace(/\s*[|–-]\s*F95\s*zone.*$/i,'').trim();
    const version=title.match(/(?:^|[\s[(])v(?:ersion)?\s*([0-9]+(?:\.[0-9]+)+(?:[a-z])?)(?:[\s\])]|$)/i);
    if (version) versions.add(version[1]);
    const developer=title.match(/\[\s*v(?:ersion)?\s*[\d.]+[a-z]?\s*\]\s*\[([^\]]+)\]\s*$/i);
    if (developer?.[1]) developers.add(cleanText(developer[1],160));
    const name=title.replace(/\s*[\[(]v(?:ersion)?\s*\d+(?:\.\d+)+.*$/i,'').trim();
    if (name&&!/^(?:F95(?:\s*zone)?|just a moment.*|access denied|loading.*)$/i.test(name)) names.add(name.slice(0,240));
  }
  const fallback=cleanText(record.title,240)||'F95 thread '+externalId;
  const title=[...names][0]||fallback;
  names.add(fallback);
  names.delete(title);
  return {externalId,links,capturedAt,title,aliases:[...names].slice(0,40),
    ...(developers.size===1&&{developer:[...developers][0]}),
    ...(versions.size===1&&{version:[...versions][0]})};
}

export function privateNotes(input) {
  if (!input) return {};
  const result={};
  for (const [field,limit] of Object.entries({title:240,developer:160,description:3000,version:80})) {
    if (!input[field]) continue;
    if (typeof input[field]!=='string'||input[field].length>limit||!cleanText(input[field],limit)) {
      throw new Error('Use plain text only for '+field+'. Omit links, paths and private credentials.');
    }
    result[field]=cleanText(input[field],limit);
  }
  if (input.tags?.length) {
    if (!Array.isArray(input.tags)||input.tags.length>32||
        input.tags.some(tag=>!cleanText(tag,64)||tag.length>64)) throw new Error('Use up to 32 short tags.');
    result.tags=[...new Set(input.tags.map(tag=>cleanText(tag,64)))];
  }
  return result;
}

export function confirmedDetails(row,request) {
  const links=exactReturnLinks(row);
  return request?.links?.length>0&&request.links.every(link=>links.includes(link))&&
    Object.entries(request.fields??{}).every(([field,value])=>field==='tags'?
      value.every(tag=>row.details.tags?.includes(tag)):row.details[field]===value);
}
