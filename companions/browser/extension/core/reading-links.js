import {accountKey} from './account-scope.js';
import {readingLinksRequest,readSavedWorkCapabilities} from './account.js';
import {get,put,transaction} from './db.js';
import {providerHost} from './game-source.js';
import {privateLink,privateNotes} from './private-links.js';
import {aniListUrl} from './archive.js';

const cacheId=owner=>'private-reading-links|'+owner;
const pendingId=owner=>'private-reading-write|'+owner;
export async function readingLinkCache(owner) {
  const cache=owner&&await get('settings',cacheId(owner));
  return cache&&{...cache,rows:cache.rows.filter(verifiedRow)};
}
export async function pendingReadingLink(owner) {
  const job=owner&&await get('settings',pendingId(owner));
  if (job&&!aniListUrl(job.payload?.url)) return job;
}
export function safeReaderUrl(value) {
  const url=privateLink(value);
  return url&&!aniListUrl(url)&&!providerHost(url)&&!/(?:^|\.)f95zone\.(?:to|com|ninja)\.?$/i.test(url.hostname)?url:null;
}

function cleanRequest(input) {
  if (!safeReaderUrl(input.url)) {
    throw new Error('Enter a public HTTP or HTTPS reader address. Omit credentials, temporary links and downloads.');
  }
  const {title,developer,description,tags=[]}=privateNotes({title:input.title,developer:input.author,
    description:input.description,tags:input.tags});
  if (!title) throw new Error('Enter a title for this private reading link.');
  const chapter=input.chapter?.trim();
  if (chapter&&(chapter.length>80||/[\p{C}]|[:][/\\]|www\./iu.test(chapter))) throw new Error('Enter a short chapter label without links.');
  if (input.readAt&&(!Number.isFinite(Date.parse(input.readAt))||Date.parse(input.readAt)>Date.now()+60000)) {
    throw new Error('Use the actual date you read this chapter, or leave it blank.');
  }
  if (input.baseRevision!=null&&(!Number.isSafeInteger(input.baseRevision)||input.baseRevision<0)) {
    throw new Error('Refresh this link before editing.');
  }
  return {title,url:input.url,tags,...(chapter&&{chapter}),...(developer&&{author:developer}),...(description&&{description}),
    ...(input.readAt&&{readAt:new Date(input.readAt).toISOString()}),...(input.baseRevision!=null&&{baseRevision:input.baseRevision})};
}

function verifiedRow(row) {
  return row&&typeof row.id==='string'&&/^[a-f0-9]{24}$/i.test(row.id)&&Number.isSafeInteger(row.revision)&&row.revision>=0&&
    safeReaderUrl(row.url)&&typeof row.title==='string'&&row.title.trim()&&Array.isArray(row.tags)&&
    row.tags.every(tag=>typeof tag==='string')&&(row.chapter==null||typeof row.chapter==='string')&&
    (row.readAt==null||Number.isFinite(Date.parse(row.readAt)));
}

async function requireSupport(account) {
  if ((await readSavedWorkCapabilities(account))?.privateReading?.revision!==1) {
    throw new Error('This Website does not support private reading links. Existing saved positions remain available.');
  }
}

async function readLinks(account) {
  const afters=new Set(),ids=new Set(),urls=new Set(),rows=[];
  let after;
  do {
    const page=await readingLinksRequest(account,{after});
    if (page?.ownerId!==account.userId||!Array.isArray(page.rows)||
        page.next!=null&&(typeof page.next!=='string'||!page.next||afters.has(page.next))) {
      throw new Error('The Website could not confirm these private reading links.');
    }
    for (const row of page.rows) {
      if (aniListUrl(row?.url)) continue;
      if (!verifiedRow(row)||ids.has(row.id)||urls.has(row.url)) throw new Error('The Website returned ambiguous private reading links.');
      ids.add(row.id);
      urls.add(row.url);
      rows.push(row);
    }
    after=page.next;
    afters.add(after);
  } while (after);
  return {id:cacheId(accountKey(account)),rows,checkedAt:Date.now()};
}

export async function refreshReadingLinks(account) {
  await requireSupport(account);
  const cache=await readLinks(account);
  await put('settings',cache);
  return {count:cache.rows.length,checkedAt:cache.checkedAt};
}

function confirmed(row,data) {
  return verifiedRow(row)&&row.url===data.url&&row.title===data.title&&
    (!data.readAt||Date.parse(row.readAt)===Date.parse(data.readAt))&&data.tags.every(tag=>row.tags.includes(tag))&&
    ['chapter','description','author'].every(key=>!data[key]||row[key]===data[key]);
}

// Persist the user's request before sending it. A lost reply reuses its original
// idempotency key. A lost readback retries only the account read.
export async function saveReadingLink(account,input) {
  const owner=accountKey(account);
  let job=await pendingReadingLink(owner);
  const payload=input?cleanRequest(input):job?.payload;
  if (!payload) throw new Error('There is no pending private link.');
  if (job&&JSON.stringify(payload)!==JSON.stringify(job.payload)) throw new Error('Retry the previous private link before starting another.');
  await requireSupport(account);
  if (!job) {
    job={id:pendingId(owner),payload,key:crypto.randomUUID()};
    await put('settings',job);
  }
  if (!job.receipt) {
    let response;
    try { response=await readingLinksRequest(account,{payload,key:job.key}); }
    catch (error) {
      if ([400,409,413,422].includes(error.status)) {
        await transaction(['settings'],'readwrite',store=>store('settings').delete(job.id));
        if (error.status===409) throw new Error('A different version is saved. Refresh private links and review the existing entry.');
      }
      throw error;
    }
    if (response?.ownerId!==account.userId||!verifiedRow(response.row)||response.row.url!==payload.url) {
      throw new Error('Missing confirmation for this account and exact reading link. Retry to verify.');
    }
    job.receipt={id:response.row.id,revision:response.row.revision};
    await put('settings',job);
  }
  const cache=await readLinks(account);
  const row=cache.rows.find(item=>item.id===job.receipt.id);
  if (!row||row.revision<job.receipt.revision) throw new Error('Waiting for independent Website readback. Retry to verify.');
  await transaction(['settings'],'readwrite',async store=>{
    await store('settings').put(cache);
    await store('settings').delete(job.id);
  });
  if (!confirmed(row,payload)) throw new Error('The Website has different details. Review the saved position before editing.');
  return {count:cache.rows.length,checkedAt:cache.checkedAt};
}

// Account-only rows stay outside local exports, catalog matching and tab cleanup.
export function manualReadingEntry(row,owner) {
  if (!owner||!verifiedRow(row)) return null;
  return {id:'manual/'+row.id,kind:'reading',title:row.title,aliases:[],tags:row.tags,manual:row,account:{key:owner},
    ...(row.readAt&&{personalStatus:'reading'}),progress:{current:row.chapter,resumeUrl:row.url,lastRead:row.readAt},
    references:[{url:row.url,source:safeReaderUrl(row.url).hostname,chapter:row.chapter}]};
}
