import {accountKey} from './account-scope.js';
import {readGameInterests,readSavedWorkCapabilities,retryDelay,saveGameInterests} from './account.js';
import {credentialUrl,digest,validateArchive,webUrl} from './archive.js';
import {describe} from './adapters.js';
import {captureBrowser} from './browser.js';
import {get,put,transaction} from './db.js';
import {providerHost,sourceKey} from './game-source.js';
import {confirmedDetails,exactReturnLinks,f95Visit,gameDetails,privateNotes} from './private-links.js';
import {indexGroups,keepOpenReason,protectionPolicy} from './keep-open.js';
import {saveArchive,saveInboxDiscoveries} from './library.js';
import {gameDiscoveries} from './transfer.js';

const jobId=owner=>'game-interests|'+owner;
const pagesId=owner=>'private-game-pages|'+owner;
export const interestId=(owner,key)=>jobId(owner)+'|'+key;
const summary=job=>job&&({archiveId:job.archiveId,count:job.count,occurrences:job.occurrences,
  held:job.held,saved:job.saved,tracked:job.tracked,error:job.error,retryAt:job.retryAt,
  paused:job.paused,stopped:job.stopped,fromFile:job.fromFile,done:!job.chunks.length});
export const interestStatus=async owner=>summary(await get('settings',jobId(owner)));
export const cachedInterestPages=async owner=>owner&&await get('settings',pagesId(owner));

async function cachePages(owner,rows) {
  const pages={id:pagesId(owner),checkedAt:Date.now(),rows:[...rows.values()]};
  await put('settings',pages);
  return pages;
}

export async function refreshInterestPages(account) {
  const capability=(await readSavedWorkCapabilities(account))?.gameInterests;
  if (capability?.revision!==1||!capability.privateDetails) {
    throw new Error('This Website cannot read F95 games. Existing local discoveries remain available.');
  }
  return cachePages(accountKey(account),await readGameInterests(account,capability.pageSize));
}

// File imports retain selected occurrences and stack metadata. A file cannot
// carry over live session identity or grant any permission to remove tabs.
export function interestArchive(file) {
  validateArchive(file);
  const capturedAt=new Date(file.capturedAt).toISOString();
  const tabs=file.tabs.filter(tab=>providerHost(webUrl(tab.url))==='F95'&&!credentialUrl(tab.pendingUrl))
    .map(tab=>({id:tab.id,tabId:tab.tabId,windowId:tab.windowId,groupId:tab.groupId,index:tab.index,
      ...(tab.groupUnknown&&{groupUnknown:true}),url:tab.url,pendingUrl:tab.pendingUrl??null,
      title:tab.title??null,pinned:file.source.kind==='browser'?tab.pinned??null:false,
      discarded:tab.discarded??null,capturedAt}));
  if (!tabs.length) throw new Error('This file contains no eligible F95 addresses.');
  const ids=new Set(tabs.map(tab=>tab.windowId));
  const groups=new Set(tabs.map(tab=>tab.windowId+':'+tab.groupId));
  const windows=file.windows.filter(window=>ids.has(window.id)).map(({id})=>({id}));
  if (new Set(windows.map(window=>window.id)).size!==ids.size||windows.length!==ids.size) {
    throw new Error('The archive has missing or duplicated windows.');
  }
  return {format:file.format,version:file.version,id:'preview',capturedAt,source:{kind:file.source.kind,previewOnly:true},
    windows,groups:file.groups.filter(group=>groups.has(group.windowId+':'+group.id))
      .map(({id,windowId,title,color,collapsed})=>({id,windowId,title,color,collapsed})),tabs};
}

async function preserveFile(owner,selection,file) {
  const archive=interestArchive({...file,tabs:selection});
  if (archive.tabs.length!==selection.length) throw new Error('Review the selected archive links again.');
  archive.id='private-'+await digest([owner,archive]);
  return saveArchive(archive,true,{owner});
}

export async function beginInterests(owner,selection,notes,heldIds=[],file) {
  const id=jobId(owner), active=await get('settings',id);
  if (active?.chunks.length) {
    if (selection) throw new Error('Resume the unfinished interest save first.');
    active.paused=false;
    if (!active.rateLimited) delete active.retryAt;
    active.failures=0;
    await put('settings',active);
    return summary(active);
  }
  if (!selection?.length) throw new Error('Select at least one eligible F95 thread.');
  const {archive,checksum}=file?await preserveFile(owner,selection,file):await captureBrowser({mode:'selected',selection},owner);
  const groups=indexGroups(archive.groups), policy=protectionPolicy((await get('settings','preferences'))?.keepOpen);
  const fields=privateNotes(notes);
  const byThread=new Map(), original=new Map(selection.map(tab=>[tab.id,tab]));
  const excluded=new Set(heldIds);
  const eligible=archive.tabs.filter(tab=>!excluded.has(tab.id)&&!tab.pendingUrl&&tab.pinned===false&&original.get(tab.id)?.title===tab.title&&
    f95Visit(tab.url)&&describe(tab.url,tab.title)?.source==='F95'&&!keepOpenReason(tab,groups,policy));
  for (const tab of eligible) {
    const key=f95Visit(tab.url).id;
    if (!byThread.has(key)) byThread.set(key,[]);
    byThread.get(key).push(tab);
  }
  if (Object.keys(fields).length&&byThread.size!==1) throw new Error('Add details for one thread at a time.');
  const tabs=[...byThread.values()].filter(group=>new Set(group.map(tab=>tab.url)).size<=50).flat();
  const {saved,held}=await saveInboxDiscoveries({...archive,tabs},owner);
  if (!saved.length) throw new Error('All selected threads are protected, ignored or ambiguous. Check the local archive.');
  const content=gameDiscoveries(saved), chunks=[];
  let size=0;
  for (const record of content.records) {
    const details={...gameDetails(record,byThread.get(record.sources[0].externalId),archive.capturedAt),...fields};
    const bytes=new TextEncoder().encode(JSON.stringify([record,details])).byteLength;
    if (!chunks.length||size+bytes>384000||chunks.at(-1).content.records.length>=3) {
      chunks.push({key:crypto.randomUUID(),content:{...content,records:[]},details:[],fields});
      size=0;
    }
    chunks.at(-1).content.records.push(record);
    chunks.at(-1).details.push(details);
    size+=bytes;
  }
  const job={id,archiveId:archive.id,checksum,chunks,fromFile:Boolean(file),count:saved.length,occurrences:archive.tabs.length,
    held:held.length+archive.tabs.length-tabs.length,saved:0,tracked:0};
  await put('settings',job);
  return summary(job);
}

const validId=value=>typeof value==='string'&&/^[a-f0-9]{24}$/u.test(value);
const validTracking=row=>row.verified===true&&validId(row.trackingId)&&validId(row.mediaId);
const confirmedInterest=row=>row?.conflict===false&&row.state==='watchlist';

// A paused request can remain on disk for review without blocking a corrected
// selection. Never mark an uncertain write as unsaved or eligible for cleanup.
export async function stopInterests(owner,archiveId) {
  return transaction(['settings'],'readwrite',async store=>{
    const table=store('settings'),job=await table.get(jobId(owner));
    if (!job?.paused||!job.chunks.length||job.archiveId!==archiveId) {
      throw new Error('The interest save changed. Refresh before stopping it.');
    }
    for (const chunk of job.chunks) for (const record of chunk.content.records) {
      const key=sourceKey('F95',record.sources[0].externalId);
      const id=interestId(owner,key);
      await table.put({...await table.get(id),id,key,state:'unresolved'});
      job.held++;
    }
    await table.put({...job,id:job.id+'|held|'+job.archiveId+'|'+job.chunks[0].key});
    const stopped={...job,chunks:[],stopped:true,paused:false,retryAt:undefined,
      error:'Unconfirmed changes remain local. Refresh account and review these threads before saving again.'};
    await table.put(stopped);
    return summary(stopped);
  });
}

export async function retryInterestsLater(owner,error,active) {
  const job=active??await get('settings',jobId(owner));
  if (!job?.chunks?.length||job.paused) return summary(job);
  job.retryAt=Date.now()+retryDelay(error,job.failures??0);
  job.failures=(job.failures??0)+1;
  job.rateLimited=error.status===429;
  job.paused=[400,401,403,404,409,413,422].includes(error.status)||job.failures>=6;
  job.error=error.message;
  await put('settings',job);
  return summary(job);
}

export async function advanceInterests(account) {
  const owner=accountKey(account), job=await get('settings',jobId(owner));
  const chunk=job?.chunks[0];
  if (!chunk||job.paused||job.retryAt>Date.now()) return summary(job);
  try {
    const local=await get('archives',job.archiveId);
    const origin=job.fromFile?local?.liveCapture===false&&local.archive.source.previewOnly===true:local?.liveCapture;
    if (!origin||local.account?.key!==owner||await digest(local.archive)!==job.checksum) {
      throw Object.assign(new Error('The local archive changed. Keep these tabs open.'),{status:409});
    }
    if (!job.negotiated) {
      const support=(await readSavedWorkCapabilities(account))?.gameInterests;
      if (support?.revision!==1||!support.planToPlay) {
        throw Object.assign(new Error('My List is unavailable. The discoveries remain local.'),{status:404});
      }
      job.legacy=!support.privateDetails;
      if (job.legacy&&chunk.details) {
        throw Object.assign(new Error('This Website cannot save original links. Keep the archive and retry after the Website is updated.'),{status:409});
      }
      job.negotiated=true;
    }
    if (!chunk.result) {
      const response=await saveGameInterests(account,chunk.content,chunk.key,chunk.details,true);
      if (response?.ownerId!==account.userId||!Array.isArray(response.rows)||response.rows.length!==chunk.content.records.length) {
        throw new Error('Waiting for the My List receipt.');
      }
      chunk.result=response.rows;
      await put('settings',job);
    }
    const fresh=await readGameInterests(account), verified=[];
    for (const {sources:[source]} of chunk.content.records) {
      const key=sourceKey(source.provider,source.externalId);
      const sent=chunk.result.filter(row=>row.provider==='F95'&&row.externalId===source.externalId);
      const current=fresh.get(key);
      if (sent.length!==1||!current||current.id!==sent[0].id||!Number.isSafeInteger(sent[0].revision)||
          current.revision<sent[0].revision) throw new Error('Waiting for confirmation from My List.');
      const detail=chunk.details?.find(item=>item.externalId===source.externalId);
      const request=detail&&{links:detail.links,fields:chunk.fields};
      const persisted=!detail||confirmedDetails(current,request);
      const state=persisted&&sent[0].conflict===false&&current.conflict===false&&current.state!=='ignored'&&
        (validTracking(current)&&validTracking(sent[0])&&current.trackingId===sent[0].trackingId&&current.mediaId===sent[0].mediaId?'tracked':
          confirmedInterest(current)&&confirmedInterest(sent[0])?'interested':null);
      verified.push({id:interestId(owner,key),interestId:current.id,key,revision:current.revision,request,
        state:state||(current.state==='ignored'?'ignored':'unresolved'),trackingId:current.trackingId,mediaId:current.mediaId});
    }
    await cachePages(owner,fresh);
    await transaction(['settings'],'readwrite',async store=>{
      for (const row of verified) {
        await store('settings').put(row);
        if (row.state==='interested') job.saved++;
        else if (row.state==='tracked') job.tracked++;
        else job.held++;
      }
      job.chunks.shift();
      delete job.error;
      delete job.retryAt;
      job.failures=0;
      await store('settings').put(job);
    });
  } catch (error) {
    return retryInterestsLater(owner,error,job);
  }
  return summary(job);
}

export async function freshInterestEvidence(account,keys,{includeTracked=false}={}) {
  const owner=accountKey(account);
  const saved=await transaction(['settings'],'readonly',store=>Promise.all(
    keys.map(key=>store('settings').get(interestId(owner,key)))));
  const evidence=new Map();
  if (!saved.some(Boolean)&&!includeTracked) return evidence;
  const current=await readGameInterests(account);
  const pending=await get('settings',jobId(owner));
  const waiting=new Set(pending?.chunks.flatMap(chunk=>chunk.content.records.map(record=>record.sources[0].externalId)));
  for (const [index,key] of keys.entries()) {
    const row=saved[index], fresh=current.get(key);
    const tracked=includeTracked&&fresh&&validTracking(fresh)&&fresh.state!=='ignored'&&fresh.conflict===false;
    const interested=row?.state==='interested'&&confirmedInterest(fresh)&&!fresh.trackingId&&
      (!fresh.mediaId||fresh.verified===true&&validId(fresh.mediaId));
    if (!fresh||waiting.has(fresh.externalId)||!tracked&&!interested||
        row&&(fresh.id!==row.interestId||fresh.revision<row.revision||row.request&&!confirmedDetails(fresh,row.request)||
          ['ignored','unresolved'].includes(row.state))) {
      evidence.set(key,null);
      continue;
    }
    evidence.set(key,{interestId:fresh.id,sourceKey:key,revision:fresh.revision,links:exactReturnLinks(fresh),
      installed:fresh.installation==='installed'||Boolean(fresh.installedVersion)||fresh.copies?.some?.(copy=>copy.available)===true,
      trackingId:fresh.trackingId,mediaId:fresh.mediaId,catalog:tracked?'Verified tracking':'Saved link'});
  }
  return evidence;
}
