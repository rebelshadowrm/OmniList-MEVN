import {accountKey,visibleToAccount} from './account-scope.js';
import {readingBatchRequest,readReadingObservations} from './account.js';
import {get,put,transaction} from './db.js';
import {aniListUrl} from './archive.js';
import {readerEntry} from './reader-library.js';
import {mangaKPage} from './mangak-migration.js';
import {safeReaderUrl} from './reading-links.js';
import {readerPosition} from './reader-position.js';
import {privateSourceResumeUrl} from './private-reading.js';
import {exactHostAlternate} from './exact-resume.js';

const kinds=new Set(['MANGA','MANHWA','MANHUA','WEBCOMIC']);
const id=value=>typeof value==='string'&&/^[a-f0-9]{24}$/u.test(value);
export const sourceId=value=>typeof value==='string'&&/^[a-f0-9]{64}$/u.test(value);
const cacheId=owner=>'linked-reading|'+owner;
const positionKey=position=>JSON.stringify([position.sourceKey,position.url,position.chapter??null]);
const positionOk=position=>readerPosition(position.url,position.chapter,position.recipe);
const invalid=()=>new Error('The Website could not confirm the complete reading list for this account.');

export function temporaryShelfFailure(error) {
  return error?.name==='TimeoutError' || (error instanceof TypeError && /failed to fetch|networkerror/i.test(error.message)) ||
    [502,503,504].includes(error?.status);
}

// Retry a dropped GET at its cursor, without re-fetching every preceding page.
// Leave throttling, session renewal and invalid responses to their own handlers.
async function shelfPage(account,after) {
  const path='/library?account=1'+(after?'&after='+after:'');
  try { return await readingBatchRequest(account,path); }
  catch (error) {
    if (!temporaryShelfFailure(error)||error.retryAfter||globalThis.navigator?.onLine===false) throw error;
    await new Promise(resolve=>setTimeout(resolve,500));
    return readingBatchRequest(account,path);
  }
}

// A source is optional. Never treat a partial page, a v119 links-only reply or
// a local capture as the owner's complete list.
export async function readReadingShelf(account) {
  const rows=[], seenSources=new Set(),seenTracking=new Set();
  let after;
  do {
    const page=await shelfPage(account,after).catch(error=>{
      if ([400,404].includes(error.status)) throw new Error('The account reading list is unavailable on this Website version.');
      throw error;
    });
    if (page?.ownerId!==account.userId||page.accountList!==true||!Array.isArray(page.rows)||
        page.next!=null&&(!id(page.next)||after&&page.next<=after)) throw invalid();
    for (const row of page.rows) {
      if ((!id(row.mediaId)&&!(row.mediaId===null&&row.identified===false&&!row.sources?.length))||
          !id(row.trackingId)||seenTracking.has(row.trackingId)||!kinds.has(row.kind)||
          !row.title||typeof row.title!=='string'||typeof row.identified!=='boolean'||!Array.isArray(row.sources)) throw invalid();
      seenTracking.add(row.trackingId);
      for (const source of row.sources) {
        if (source.ownerId!=null&&source.ownerId!==account.userId||source.mediaId!=null&&source.mediaId!==row.mediaId||
            source.trackingId!=null&&source.trackingId!==row.trackingId) throw invalid();
        if ((!sourceId(source.sourceKey)&&source.sourceKey!=='exact:'+row.trackingId)||
            seenSources.has(source.sourceKey)||!Number.isSafeInteger(source.sourceRevision)||source.sourceRevision<0||
            !Array.isArray(source.positions)||source.batchId!=null&&!id(source.batchId)) throw invalid();
        seenSources.add(source.sourceKey);
      }
      rows.push({...row,sources:row.sources.filter(source=>!aniListUrl(source.url))});
    }
    after=page.next;
  } while (after);
  return rows;
}

// A saved landing page can be opened without creating a chapter observation.
function seriesPage(link) {
  const url=safeReaderUrl(link?.url);
  const page=mangaKPage(url);
  return !!page&&!page.chapter&&url.href===link.url&&sourceId(link.sourceKey)&&
    (!link.series||link.series===page.series);
}

function positionsFor(row,source) {
  const {series,pattern,origin}=source;
  const recipe=origin?{origin,series,pattern}:undefined;
  return [source,...source.positions].map(({url,chapter})=>{
    const alternate=source.sourceKey==='exact:'+row.trackingId&&chapter===source.chapter&&
      exactHostAlternate({url:source.url,chapter,source:recipe,alternateUrl:url});
    return {url,chapter,recipe:alternate?{...recipe,origin:new URL(url).origin}:recipe,
      sourceKey:source.sourceKey,trackingId:row.trackingId};
  }).filter(positionOk);
}

const count=value=>Number.isFinite(value)&&value>=0?value:null;
const time=value=>Number.isFinite(Date.parse(value))&&Date.parse(value)<=Date.now()+60000?value:null;
export function accountWorks(rows) {
  const works=new Map();
  for (const row of rows) {
    const work=works.get(row.trackingId)??{mediaId:row.mediaId,title:row.title,status:row.status,kind:row.kind,
      trackingId:row.trackingId,anilistId:row.anilistId,path:row.path,positions:[],resume:null,seriesLinks:[],
      favorite:row.favorite===true,format:row.format??row.kind,chaptersRead:count(row.chaptersRead),
      chapterCount:row.chapterCount>0?count(row.chapterCount):null,publishedComplete:row.publishedComplete===true,
      lastReadAt:time(row.lastReadAt)};
    if (work.mediaId!==row.mediaId) continue;
    works.set(row.trackingId,work);
    // A newly saved page may still need catalog details. Its owner can
    // reopen an exact, server-returned chapter without inferring an edition.
    const sources=row.sources.filter(source=>!aniListUrl(source.url)&&(row.identified?
      source.resolution==='identified':id(row.mediaId)&&sourceId(source.sourceKey)&&
        ['not-searched','no-match','incomplete','retryable','authentication-required'].includes(source.resolution)))
      .sort((a,b)=>Number(b.sourceKey===row.selectedSourceKey)-Number(a.sourceKey===row.selectedSourceKey)||
        (Date.parse(b.observedAt)||0)-(Date.parse(a.observedAt)||0));
    const positions=new Map(work.positions.map(item=>[positionKey(item),item]));
    for (const source of sources) {
      if (source.chapter==null) {
        const link={url:source.url??source.seriesUrl,series:source.series,sourceKey:source.sourceKey,trackingId:row.trackingId};
        if (seriesPage(link)&&!work.seriesLinks.some(item=>item.url===link.url)) work.seriesLinks.push(link);
        continue;
      }
      if (sourceId(source.sourceKey)&&source.positions.length>=10) work.historyAvailable=true;
      const options=positionsFor(row,source);
      if (!options.length||options[0].url!==source.url||options[0].chapter!==source.chapter) continue;
      for (const item of options) positions.set(positionKey(item),item);
      // Numeric reader routes follow the account chapter. A tagged chapter
      // or an opaque episode ID still needs its original destination.
      const first=options[0],recipe=first.recipe;
      if (!work.resume&&row.resumeChapter&&(!row.selectedSourceKey||row.selectedSourceKey===source.sourceKey)&&
          (row.selectedSourceKey||sources.length===1)&&/^\d+(?:\.\d+)?$/.test(row.resumeChapter)&&
          /^\d+(?:\.\d+)?$/.test(source.chapter)&&recipe?.origin==='https://mangak.io'&&
          !recipe.pattern?.includes('/titles/')&&privateSourceResumeUrl(recipe,source.chapter)===source.url) {
        const url=privateSourceResumeUrl(recipe,row.resumeChapter);
        const current={...first,url,chapter:row.resumeChapter};
        if (url&&positionOk(current)) {
          positions.set(positionKey(current),current);
          work.resume=current;
        }
      }
      if (!work.resume&&(!row.selectedSourceKey||row.selectedSourceKey===source.sourceKey)&&
          (source.chapter===row.resumeChapter||row.resumeChapter==null&&source.selected===true)) {
        work.resume=options[0];
        work.detailsPending=!row.identified;
        work.status=row.status;
        work.trackingId=row.trackingId;
      }
    }
    work.positions=[...positions.values()];
  }
  return [...works.values()].sort((a,b)=>a.title.localeCompare(b.title,undefined,{numeric:true,sensitivity:'base'}));
}

// Older devices only cached confirmed source bindings, not the full account.
export const linkedWorks=rows=>accountWorks(rows).filter(work=>work.positions.length);

export async function setReadingFavorite(account,{trackingId,mediaId,favorite}) {
  if (!id(trackingId)||!id(mediaId)||typeof favorite!=='boolean') throw invalid();
  const owner=accountKey(account);
  const cache=await cachedLinkedReading(owner);
  const work=cache?.works.find(item=>item.trackingId===trackingId&&item.mediaId===mediaId);
  if (!work) throw invalid();
  const result=await readingBatchRequest(account,'/favorite',{method:'POST',payload:{trackingId,mediaId,favorite}});
  if (result?.ownerId!==account.userId||result.trackingId!==trackingId||result.mediaId!==mediaId||
      result.favorite!==favorite) throw new Error('Could not confirm the star for this account. Refresh and retry.');
  work.favorite=favorite;
  await put('settings',cache);
  return {favorite};
}

// A local position can be retained on a confirmed source, but it must never
// introduce a work, establish a source or change the selected Resume URL.
function includeAlternates(owner,works,records) {
  const prefix='reading-batch|'+owner+'|source|';
  const locals=new Map(records.map(local=>[local.id,local]));
  for (const work of works) {
    const seen=new Set(work.positions.map(positionKey));
    const sources=new Map(work.positions.map(position=>[position.sourceKey,position]));
    for (const [sourceKey,{trackingId,recipe}] of sources) {
      const local=locals.get(prefix+sourceKey);
      if (!sourceId(sourceKey)||local?.binding?.sourceKey!==sourceKey||local.binding.mediaId!==work.mediaId||
          local.binding.trackingId!==trackingId) continue;
      for (const {url,chapter} of local.observations??[]) {
        const position={sourceKey,trackingId,url,chapter:chapter??null,recipe,local:true};
        if (!positionOk(position)||seen.has(positionKey(position))) continue;
        work.positions.push(position);
        seen.add(positionKey(position));
      }
    }
  }
}

export async function refreshLinkedReading(account) {
  const owner=accountKey(account);
  const rows=await readReadingShelf(account);
  const [previous,sources]=await transaction(['settings'],'readonly',store=>Promise.all([
    store('settings').get(cacheId(owner)),store('settings').prefixed('reading-batch|'+owner+'|source|'),
  ]));
  const works=accountWorks(rows);
  const byTracking=new Map((previous?.owner===owner?previous.works:[]).map(work=>[work.trackingId,work]));
  for (const work of works) {
    const prior=byTracking.get(work.trackingId);
    if (!prior||prior.mediaId!==work.mediaId) continue;
    const seen=new Set(work.positions.map(positionKey));
    const sources=new Set(work.positions.map(item=>item.trackingId+'|'+item.sourceKey));
    for (const position of prior.positions) {
      if (position.history&&positionOk(position)&&sources.has(position.trackingId+'|'+position.sourceKey)&&!seen.has(positionKey(position))) {
        work.positions.push(position);
      }
    }
  }
  includeAlternates(owner,works,sources);
  const cache={id:cacheId(owner),owner,accountList:true,works,checkedAt:Date.now()};
  await put('settings',cache);
  return {cache,rows};
}

export async function cachedLinkedReading(owner) {
  if (!owner) return;
  const cache=await get('settings',cacheId(owner));
  if (cache?.owner===owner) {
    cache.works=cache.works.filter(work=>kinds.has(work.kind)&&id(work.trackingId)&&
      (id(work.mediaId)||work.mediaId===null&&!work.positions?.length));
    cache.legacyLinks=cache.works.some(work=>!Array.isArray(work.seriesLinks));
    for (const work of cache.works) {
      work.seriesLinks=(work.seriesLinks??[]).filter(link=>link.trackingId===work.trackingId&&seriesPage(link));
      work.positions=work.positions.filter(value=>value.trackingId===work.trackingId&&positionOk(value));
      work.resume=work.resume&&work.positions.find(item=>positionKey(item)===positionKey(work.resume))||null;
    }
    return cache;
  }
  // On the first offline launch after upgrading, use only the preceding build's
  // verified bindings that still agree with its complete same-owner sync.
  const prefix='reading-batch|'+owner+'|source|';
  const [checkpoint,sources,remote]=await transaction(['settings','remote'],'readonly',store=>Promise.all([
    store('settings').get('sync|'+owner),store('settings').prefixed(prefix),store('remote').prefixed(owner+'|tracking|'),
  ]));
  if (!checkpoint?.lastCompleteAt||checkpoint.rebuilding) return;
  const known=new Map(remote.filter(row=>row.key===owner&&row.change.type==='tracking'&&!row.change.deleted)
    .map(row=>[row.change.id,row.change]));
  const rows=[];
  for (const local of sources) {
    const binding=local.binding,change=known.get(binding?.trackingId),value=change?.value;
    if (binding?.state!=='linked'||binding.resolution!=='identified'||binding.workState!=='identified'||
        !id(binding.trackingId)||!id(binding.mediaId)||!sourceId(binding.sourceKey)||local.id!==prefix+binding.sourceKey||
        !Number.isSafeInteger(binding.revision)||binding.revision!==change?.revision||binding.mediaId!==value?.media?.id||
        !kinds.has(value.media.kind)||value.media.provisional||value.privateReadingManaged||value.privateReading||
        value.privateReadingIdentity||value.resumeChapter!==binding.resumeChapter||
        !local.observations?.some(position=>position.url===binding.resumeUrl&&position.chapter===binding.resumeChapter)) continue;
    rows.push({trackingId:binding.trackingId,mediaId:binding.mediaId,kind:value.media.kind,title:value.media.title,
      status:value.status,resumeChapter:value.resumeChapter,identified:true,
      sources:[{sourceKey:binding.sourceKey,resolution:'identified',url:binding.resumeUrl,chapter:binding.resumeChapter,positions:[]}]});
  }
  const works=linkedWorks(rows);
  includeAlternates(owner,works,sources);
  if (works.length) return {id:cacheId(owner),owner,works,checkedAt:Date.parse(checkpoint.lastCompleteAt)};
}

export async function linkedHistory(account,mediaId,trackingId) {
  const owner=accountKey(account),cache=await cachedLinkedReading(owner);
  const work=cache?.works.find(item=>item.mediaId===mediaId&&(!trackingId||item.trackingId===trackingId));
  if (!work) throw invalid();
  const seen=new Set(work.positions.map(positionKey));
  const sources=new Map(work.positions.map(item=>[item.sourceKey,item]));
  for (const [sourceKey,{trackingId,recipe}] of sources) {
    if (!sourceId(sourceKey)) continue;
    let after;
    do {
      const page=await readReadingObservations(account,trackingId,sourceKey,after);
      if (page?.sourceKey!==sourceKey||page.trackingId!==trackingId||!Array.isArray(page.observations)||
          page.next!=null&&(!id(page.next)||after&&page.next<=after)) throw invalid();
      for (const event of page.observations) {
        const position={sourceKey,trackingId,recipe,url:event.resumeUrl,chapter:event.resumeChapter??null,history:true};
        if (!positionOk(position)||seen.has(positionKey(position))) continue;
        work.positions.push(position);
        seen.add(positionKey(position));
      }
      after=page.next;
    } while (after);
  }
  await put('settings',cache);
  return work.positions;
}

export async function openLinkedReading(owner,mediaId,position) {
  const cache=await cachedLinkedReading(owner);
  const work=cache?.works.find(item=>item.mediaId===mediaId&&item.trackingId===position?.trackingId);
  const landing=work?.seriesLinks.find(link=>link.sourceKey===position?.sourceKey&&link.url===position.url);
  if (landing&&seriesPage(landing)) return chrome.tabs.create({url:landing.url}).then(()=>undefined);
  const match=work?.positions.find(item=>item.trackingId===position?.trackingId&&positionKey(item)===positionKey(position));
  if (!match||!positionOk(match)) throw new Error('This saved position changed. Refresh the reading library.');
  await chrome.tabs.create({url:match.url});
}

export async function readingReview(owner,cache,rows,editionBatches=new Map()) {
  const [allEntries,outbox,sources,pending,manual,job]=await transaction(['entries','outbox','settings'],'readonly',store=>Promise.all([
    store('entries').all(),store('outbox').all(),
    owner?store('settings').prefixed('reading-batch|'+owner+'|source|'):[],
    owner?store('settings').prefixed('saved-reading-progress|'+owner+'|'):[],
    owner?store('settings').get('private-reading-write|'+owner):null,
    owner?store('settings').get('reading-batch|'+owner):null,
  ]));
  const entries=allEntries.map(readerEntry).filter(item=>item?.kind==='reading'&&visibleToAccount(item,owner));
  const jobs=new Map(outbox.filter(item=>owner&&item.accountKey===owner).map(item=>[item.id,item]));
  const edits=new Map(pending.filter(item=>!aniListUrl(item.observation?.resumeUrl)).map(item=>[item.sourceKey,item]));
  const hosted=new Map(rows?.flatMap(item=>item.sources.filter(source=>!aniListUrl(source.url))
    .map(source=>[source.sourceKey,{source,item}]))??[]);
  // A chapter can be reopened before the title is identified. A matching
  // series can also be fully linked without having any chapter yet.
  const linked=new Set(rows?[...hosted].filter(([,v])=>v.item.identified&&v.source.resolution==='identified')
    .map(([key])=>key):cache?.works.filter(w=>!w.detailsPending).flatMap(w=>w.positions.map(p=>p.sourceKey))??[]);
  const queue=[],covered=new Set();
  const names={
    ambiguous:'The edition choices are incomplete or out of date. Retry from Sync options.',
    separate:'Kept separate from the suggested editions. The original position is preserved.',
    'no-match':'No matching edition was found.',incomplete:'The catalog information was incomplete.',
    retryable:'The provider deferred this lookup. Retry from Sync options.',
    'authentication-required':'Provider access is required before retrying.',
    'not-searched':'No catalog lookup has completed yet.',
  };
  function append(title,item,sourceKey,entryId) {
    const edit=edits.get(sourceKey),sync=jobs.get(entryId),source=hosted.get(sourceKey)?.source;
    const canChoose=Boolean(source?.batchId&&editionBatches.get(sourceKey)===source.batchId);
    const reason=sync?.error??(sync?'Waiting to sync account edits.':edit?.state==='conflict'?'Two reading positions need a decision.':
      edit?'A reading position is awaiting verification.':item?.binding&&item.resumeChoiceNeeded?'Choose a saved reading position.':
      canChoose?'Choose the matching edition in Conflicts.':
      names[source?.resolution]??(job?.error||'The Website has not confirmed this source yet.'));
    queue.push({entryId,title,reason,conflict:canChoose,edit:sync?.status==='conflict'||edit?.state==='conflict',
      retrySync:Boolean(sync||edit),sourceKey:edit?sourceKey:undefined});
  }
  const byEntry=new Map();
  for (const source of sources) for (const entryId of source.entryIds??[]) {
    if (!byEntry.has(entryId)) byEntry.set(entryId,[]);
    byEntry.get(entryId).push(source);
  }
  for (const entry of entries) {
    const matches=byEntry.get(entry.id)??[];
    // A capture is an optional input to a scan, never a failed sync.
    if (!matches.length&&jobs.has(entry.id)) append(entry.title,null,null,entry.id);
    for (const source of matches) {
      const key=source.id.split('|').at(-1);
      covered.add(key);
      if (!linked.has(key)||edits.has(key)||jobs.has(entry.id)||source.resumeChoiceNeeded) append(entry.title,source,key,entry.id);
    }
  }
  for (const [key,{source,item}] of hosted) {
    if (!linked.has(key)&&!covered.has(key)) append(source.title||item.title,source,key);
  }
  if (manual&&!aniListUrl(manual.payload?.url)) queue.push({title:manual.payload?.title??'Private reading link',reason:'A private link is waiting to be saved.',manual:true});
  return {captures:entries.length,linked:cache?.works.filter(work=>work.resume).length,pending:queue.filter(item=>!item.conflict).length,queue};
}
