// Runs only inside the extension's isolated parser, after explicit site access.
// Browser-managed credentials stay with F95. No remote code, forms or HTML are
// forwarded to either companion. The target and fields are fixed here.
const source='https://f95zone.to';
const numeric=value=>typeof value==='string' && /^[1-9]\d{0,15}$/.test(value);
const text=(value,max=180)=>typeof value==='string'||Number.isSafeInteger(value)
  ? String(value).replace(/<[^>]*>|(?:https?|ftp|file):\S+|www\.\S+/ig,' ')
    .replace(/\b(?:password|token|cookie|session)\s*=\s*\S+|\bBearer\s+\S+|\/{2,}/ig,' ')
    .replace(/[\u0000-\u001f\u007f<>\\]/g,' ').replace(/\s+/g,' ').trim().slice(0,max) : '';
// Chromium checks inline CSS even in DOMParser's detached document. Discard
// presentation before parsing. The offscreen CSP remains the security boundary.
export function withoutStyles(raw) {
  const tags=/<(!--|[a-z][^\t\n\f\r />]*)/gi;
  // HTML also recognizes attributes after a stray slash or directly after
  // a closing quote. Consume whole values so literal "style=" in a link,
  // title or data field is never mistaken for an attribute.
  const attribute=/[\t\n\f\r /]*([^\t\n\f\r />=]+|=)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"[^"]*"|'[^']*'|[^"'\t\n\f\r >][^\t\n\f\r >]*))?/y;
  const endTag=/[\t\n\f\r /]*>/y;
  const parts=[];
  let start=0,match;
  while ((match=tags.exec(raw))) {
    const name=match[1].toLowerCase();
    if (name==='!--') {
      const close=/--!?>/g;
      close.lastIndex=tags.lastIndex-2;
      if (!close.test(raw)) break;
      tags.lastIndex=close.lastIndex;
      continue;
    }
    while (tags.lastIndex<raw.length) {
      attribute.lastIndex=tags.lastIndex;
      const attr=attribute.exec(raw);
      if (!attr) break;
      if (name!=='style'&&attr[1].toLowerCase()==='style') {
        parts.push(raw.slice(start,attr.index));
        start=attribute.lastIndex;
        if (!/[\t\n\f\r />]/.test(raw[start])) parts.push(' ');
      }
      tags.lastIndex=attribute.lastIndex;
    }
    endTag.lastIndex=tags.lastIndex;
    if (!endTag.test(raw)) continue;
    tags.lastIndex=endTag.lastIndex;
    if (['style','script','title','textarea'].includes(name)) {
      const close=new RegExp('</'+name+'(?=[\\t\\n\\f\\r />])[^>]*>','ig');
      close.lastIndex=tags.lastIndex;
      tags.lastIndex=close.test(raw)?close.lastIndex:raw.length;
      if (name==='style') {
        parts.push(raw.slice(start,match.index));
        start=tags.lastIndex;
      }
    }
  }
  return parts.length?parts.join('')+raw.slice(start):raw;
}
const html=raw=>new DOMParser().parseFromString(withoutStyles(raw),'text/html');
function fail(failure,retryAfter) { throw Object.assign(Error(failure),{failure,retryAfter}); }
function cooldown(value) {
  const seconds=Number(value)||Math.ceil((Date.parse(value)-Date.now())/1000);
  return Number.isFinite(seconds)&&seconds>0?Math.min(Math.ceil(seconds),86400):300;
}
async function get(path,signal,body) {
  const response=await fetch(source+path,{credentials:'include',cache:'no-store',referrerPolicy:'no-referrer',signal,
    ...(body?{method:'POST',body}:{})});
  const url=new URL(response.url);
  if (url.origin!==source) fail('access_denied');
  if (response.status===429) fail('rate_limited',cooldown(response.headers.get('Retry-After')));
  if (response.headers.get('cf-mitigated')==='challenge') fail('site_challenge');
  if (Number(response.headers.get('Content-Length'))>4000000) fail('parser_failure');
  const raw=await response.text();
  if (raw.length>4000000) fail('parser_failure');
  if (/data-template=["']f95rl_paused|<title>\s*too many requests/i.test(raw))
    fail('rate_limited',cooldown(response.headers.get('Retry-After')));
  if (/<title>\s*(?:just a moment|attention required|security verification)|_cf_chl_opt/i.test(raw))
    fail('site_challenge');
  if (url.pathname.startsWith('/login')||response.status===401||
      /you have to be logged in to see latest updates|<title>\s*log in\s*\|\s*f95zone/i.test(raw)) fail('login_required');
  if (!response.ok) fail(response.status===403?'access_denied':'provider_http_error');
  return {raw,url};
}

export function visitor(doc) {
  const root=doc.documentElement;
  const user=doc.querySelector("a.p-navgroup-link--user, a.p-navgroup-link[href^='/account/']");
  if (root.dataset.loggedIn==='false'||(!user&&doc.querySelector("form[action^='/login/'], a.p-navgroup-link--logIn")))
    fail('login_required');
  if (!user) fail('member_unavailable');
  const ids=new Set();
  const add=id=>{if(numeric(id)) ids.add(id);};
  add(user.dataset.userId);
  add(user.querySelector('[data-user-id]')?.dataset.userId);
  add(user.querySelector('img')?.getAttribute('src')?.match(/\/avatars\/[a-z]+\/\d+\/(\d+)\./i)?.[1]);
  const menu=doc.querySelector("#account-visitor-menu, .menu--account, [data-menu='account']");
  add(menu?.querySelector("a.username[href*='/members/']")?.getAttribute('href')?.match(/\/members\/(?:[^/?#]+\.)?(\d+)\/?(?:[?#].*)?$/)?.[1]);
  add(doc.querySelector('.avatarEditor .avatar[data-user-id], .avatarWrapper .avatar[data-user-id]')?.dataset.userId);
  if (ids.size!==1) fail('member_unavailable');
  return [...ids][0];
}

export function game(row) {
  const item={thread_id:String(row?.thread_id),title:text(row?.title,600)};
  if (!numeric(item.thread_id)||!item.title) fail('parser_failure');
  for (const key of ['creator','version','engine','status','updated']) {
    const value=text(key==='updated'?row.updated||row.ts||row.date:row[key],400);
    if (value) item[key]=value;
  }
  if (typeof row.cover==='string'&&row.cover.length<=2048&&/^https:\/\/(preview|attachments)\.f95zone\.to\/[^?#\\\s]+$/.test(row.cover))
    item.cover=row.cover;
  for (const key of ['tags','prefixes','aliases']) if (Array.isArray(row[key])) {
    item[key]=row[key].slice(0,64).map(entry=>text(entry?.name??entry?.id??entry)).filter(Boolean);
  }
  return item;
}
function term(args) {
  if (!Number.isInteger(args.page)||args.page<1||args.page>10||typeof args.term!=='string'||
      !args.term||/[/@:=]/.test(args.term)||args.term!==text(args.term,200)) fail('parser_failure');
}
async function search(args,signal) {
  term(args);
  if (!['search','creator'].includes(args.field)) fail('parser_failure');
  const path='/sam/latest_alpha/latest_data.php';
  const p=new URLSearchParams({cmd:'list',cat:'games',page:args.page,[args.field]:args.term,sort:'likes',rows:15});
  const {raw,url}=await get(path+'?'+p,signal);
  if (url.pathname!==path) fail('parser_failure');
  let body;
  try { body=JSON.parse(raw); } catch { fail('parser_failure'); }
  if (body?.status==='error') fail('provider_error');
  const rows=body?.msg?.data;
  if (body?.status!=='ok'||!Array.isArray(rows)||rows.length>15) fail('parser_failure');
  return {items:rows.map(game)};
}
async function forum(args,account,signal) {
  term(args);
  if (args.mode!=='forum') fail('parser_failure');
  // Submit only F95's own title search form. Its anti-forgery field is local
  // to this request and is never part of a returned value.
  const antiForgery=account.querySelector('input[name="_xfToken"]')?.value||account.documentElement.dataset.csrf;
  if (!antiForgery) fail('parser_failure');
  const {raw,url}=await get('/search/search/',signal,new URLSearchParams({_xfToken:antiForgery,
    keywords:args.term,search_type:'post','c[title_only]':'1','c[nodes][0]':'2','c[child_nodes]':'1',order:'relevance'}));
  const doc=html(raw);
  const main=doc.querySelector('.p-body-main, .p-body');
  if (!main) fail('parser_failure');
  const items=[];
  for (const heading of main.querySelectorAll('.contentRow-title')) {
    for (const link of heading.querySelectorAll('a[href]')) {
      const dest=new URL(link.getAttribute('href'),url);
      const id=dest.pathname.match(/^\/threads\/(?:[^/]+\.)?([1-9]\d{0,15})(?:\/|$)/)?.[1];
      const title=text(link.textContent);
      if (dest.origin===source&&id&&title) { items.push([id,title]); break; }
    }
  }
  if (!items.length&&!/no results found|no results were found/i.test(main.textContent))
    fail(/wait \d+ seconds|try again later/i.test(main.textContent)?'rate_limited':'parser_failure');
  return {items:items.slice(0,100),more:Boolean(main.querySelector('.pageNav-jump--next, a[rel="next"]'))};
}
export // Only the developer credit line of the opening post. Never follow an outbound link.
function creatorProfiles(post) {
  const profiles = new Set();
  function profile(raw) {
    let u;
    try { u = new URL(raw); } catch { return; }
    if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.port) return;
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const path = u.pathname.toLowerCase().replace(/\/$/, '');
    let site, name;
    if (host === 'patreon.com') {
      site = 'patreon';
      name = path.match(/^\/(?:(?:c|join)\/)?([\w-]{3,72})(?:\/(?:overview|posts|membership))?$/)?.[1];
    } else if (/^subscribestar\.(adult|com)$/.test(host)) {
      site = 'subscribestar';
      name = path.match(/^\/([\w-]{3,72})$/)?.[1];
    } else if (host === 'twitter.com' || host === 'x.com') {
      site = 'x';
      name = path.match(/^\/(\w{3,15})$/)?.[1];
    } else {
      site = 'itch';
      name = host === 'itch.io' ? path.match(/^\/profile\/([a-z0-9][a-z0-9-]{2,62})$/)?.[1]
        : host.match(/^([a-z0-9][a-z0-9-]{2,62})\.itch\.io$/)?.[1];
    }
    if (name && !/^(posts|user|join|home|login|signup|explore|intent|share|search|settings|support|api|static|assets|store|community|download|uploads|img|www|about|messages|notifications|discover|privacy)$/.test(name))
      profiles.add(site + ':' + name);
  }
  let line = '', links = [], remaining = 10000;
  function flush() {
    if (/^\s*(?:developer(?:\s*\/\s*publisher)?|dev|creator|author|artist|publisher\s*\/\s*developer)\s*[:\-\u2013\u2014]/i.test(line))
      for (const href of links) profile(href);
    line = '';
    links = [];
  }
  function visit(node) {
    if (--remaining < 0) return;
    if (node.nodeType === 3) { line += node.textContent; return; }
    if (/^(BLOCKQUOTE|SCRIPT|STYLE|PRE|CODE)$/.test(node.tagName)) return;
    const boundary = /^(BR|DIV|P|LI|TR|HR)$/.test(node.tagName);
    if (boundary) flush();
    if (node.tagName === 'A') links.push(node.getAttribute('href'));
    for (const child of node.childNodes) visit(child);
    if (boundary) flush();
  }
  visit(post);
  flush();
  return [...profiles].slice(0, 16);
}
async function thread({id,versions},signal) {
  if (!numeric(id)||!Array.isArray(versions)||versions.length>24||
    versions.some(value=>typeof value!=='string'||value.length>48||!/^\d+(?:\.\d+){1,5}[a-z]?$/i.test(value))) fail('parser_failure');
  const {raw,url}=await get('/threads/'+id+'/',signal);
  const doc=html(raw);
  const canonical=new URL(doc.querySelector('link[rel=canonical]')?.getAttribute('href')||url,url);
  if (canonical.origin!==source||canonical.pathname.match(/^\/threads\/(?:[^/]+\.)?(\d+)(?:\/|$)/)?.[1]!==id) fail('parser_failure');
  const title=text(doc.querySelector('h1.p-title-value')?.textContent,600);
  if (!title) fail('parser_failure');
  const post=doc.querySelector('article.message--post .message-body .bbWrapper');
  const profiles=post ? creatorProfiles(post) : [];
  const clues={};
  const releases=versions.map(v=>v.replaceAll('.','\\.')).join('|');
  const terms='book\\s*(?:one|two|three|[123])|b[123]\\b|season\\s*(?:one|two|three|[123])|s[123]\\b|(?:first|second|third)\\s+season|remake|rework|remaster|reboot|legacy|original|chapter\\s*\\d{1,2}';
  const marker=new RegExp('\\b(?:'+terms+(releases?'|v?(?:'+releases+')':'')+')\\b','gi');
  if (post) {
    for (const br of post.querySelectorAll('br')) br.replaceWith('\n');
    for (const line of post.textContent.slice(0,100000).split(/\n+/).filter(Boolean)) {
      for (const match of line.matchAll(marker)) {
        const key=text(match[0].toLowerCase(),50);
        if (!clues[key]&&Object.keys(clues).length>=32) continue;
        const snippet=text(line.slice(Math.max(0,match.index-65),match.index+120));
        if (!snippet) continue;
        const values=clues[key]??=[];
        if (values.length<3&&!values.includes(snippet)) values.push(snippet);
      }
    }
  }
  return {id,title,firstPostRead:!!post,clues,...(post && {profiles})};
}

export async function readF95({operation,args,memberId}) {
  try {
    const signal=AbortSignal.timeout(18500);
    if (!['member','search','forum','thread'].includes(operation)) fail('unavailable');
    const {raw,url}=await get('/account/',signal);
    if (!url.pathname.startsWith('/account/')) fail('member_unavailable');
    const account=html(raw);
    const current=visitor(account);
    if (memberId!=null&&current!==memberId) fail('member_mismatch');
    let data={};
    if (operation==='search') data=await search(args,signal);
    if (operation==='forum') data=await forum(args,account,signal);
    if (operation==='thread') data=await thread(args,signal);
    return {memberId:current,data};
  } catch (error) {
    return {failure:error.failure||'request_interrupted',...(error.retryAfter&&{retryAfter:error.retryAfter})};
  }
}
