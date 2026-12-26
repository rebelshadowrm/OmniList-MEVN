import {all,get,put,transaction} from './db.js';
import {accountKey,privateRulesForAccount,visibleToAccount} from './account-scope.js';
import {pullAccount,readInventoryBatch,readSavedWorkCapabilities,readingBatchRequest,retryDelay,setTentativeReadingRating} from './account.js';
import {observedKey,readbackLimit,verifyReadingBinding} from './reading-evidence.js';
export {verifiedReadingCleanup} from './reading-evidence.js';
import {compareChapters,describe} from './adapters.js';
import {aniListUrl,digest,webUrl} from './archive.js';
import {loadPrivateAliasCache,privateAliasCache,privateAliasSources,privateMetadataTtl,readPrivateAliasPage,rememberPrivateAliasMetadata} from './private-aliases.js';
import {hasReaderGrant} from './reader-access.js';
import {exactResumeDestination} from './exact-resume.js';
import {safeChapter} from './private-chapters.js';
import {readingPayloadParts} from './reading-transport.js';
import {publicReadingText,readingLookupKey} from './reading-lookup.js';
import {compareEditions,personalEvidence,readingChoiceRevisions,rememberReadingChoice,reviewEvidence} from './reading-assistance.js';
import {captureMangaKRoot,describeMangaKCapture,mangaBuddy,mangaK,mangaKLocator,mangaKResume} from './mangak-migration.js';
import {adaptReaderInterval,defaultReaderPacing,isLoopbackWebsite,readReaderPacing,readerBackoffDue,readerNetworkRetryMs,readerPacingDue} from './reader-pacing.js';

const jobKey = account => 'reading-batch|'+accountKey(account);
const urlFor = value => {
  const url=webUrl(value);
  return url?.protocol==='https:' && !aniListUrl(url) && !url.port && !url.username && !url.password &&
    /^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/iu.test(url.hostname) && !/\.(local|localhost)$/iu.test(url.hostname) &&
    value.length<=2048 && !/[\s\\]/u.test(value) ? url : null;
};
const kind = value => ['MANGA','MANHWA','MANHUA','WEBCOMIC'].includes(value) ? value : undefined;
export function publicMetadata(entry,evidence,revision) {
  const title=evidence?.metadata.title??entry.title;
  const name=publicReadingText(title,revision?500:180);
  if (!name) return null;
  const aliases=evidence?.aliases??entry.aliases??[];
  const qualified=aliases.find(alias=>readingLookupKey(alias)===readingLookupKey(name)+' the comic');
  const unique=new Map();
  for (const value of qualified?[qualified,...aliases]:aliases) {
    const title=publicReadingText(value,revision?500:180), key=readingLookupKey(title);
    if (title && key!==readingLookupKey(name) && !unique.has(key)) unique.set(key,title);
  }
  const credits=evidence?.creators??[
    ...[...new Set(evidence?.metadata.authors)].map(name=>({name,role:'author'})),
    ...[...new Set(evidence?.metadata.artists)].map(name=>({name,role:'artist'})),
  ];
  const creators=credits.flatMap(({name,role})=>{
    name=publicReadingText(name,120);
    role=publicReadingText(role,64);
    return name?[{name,...(role&&{role})}]:[];
  });
  const synopsis=evidence?.metadata.summary?.replace(/<[^>]*>/gu,' ').replace(/[\p{Cc}\p{Cf}\s]+/gu,' ')
    .replace(/(?:https?|ftp|file):\/\/\S+/giu,'').trim().slice(0,revision?4000:2000).trim();
  const names=[...unique.values()];
  return {title:name,aliases:revision?names:names.slice(0,4),creators:revision?creators:creators.slice(0,8),
    ...(synopsis&&{synopsis}),medium:kind(evidence?.metadata.kind)};
}

const planId=job=>job.id+'|plan';
const resultId=(job,index)=>job.id+'|root|'+index;
const migrationResultId=(job,root)=>job.id+'|migration-root|'+root;
const httpAuditId=(job,attempt)=>job.id+'|http-audit|'+(job.scan?.key??job.key)+'|'+attempt;

const hasUpload=job=>Boolean(job.payload||job.batchId);
const hasPendingParts=job=>hasUpload(job)||Boolean(job.deferredParts?.length);
const incrementalPartSize=8;
const due=value=>Date.parse(value)||0;
const uploadDueAt=job=>Math.max(due(job.retryAt),job.activeUpload?.until??0);
const partialDueAt=(job,task)=>Math.max(due(task.retryAt),job.activeReadback?.until??0);
function nextReadingRetry(job) {
  if (!job.incremental) return job.retryAt;
  const times=[...(job.scan?[due(job.scan.retryAt)]:[]),...(hasUpload(job)?[uploadDueAt(job)]:[]),
    ...(!hasUpload(job)?(job.deferredParts??[]).map(part=>due(part.retryAt)):[]),
    ...(job.partialReads??[]).map(task=>partialDueAt(job,task))];
  const earliest=Math.min(...times);
  return Number.isFinite(earliest)&&earliest>0?new Date(earliest).toISOString():undefined;
}

function setScanRetry(job,value) {
  if (job.incremental) job.scan.retryAt=value;
  else job.retryAt=value;
}

async function probeSeries(owner,{source,title}) {
  if (!await hasReaderGrant(source.origin)) return {status:'permission-needed'};
  await loadPrivateAliasCache();
  const cached=privateAliasCache(owner,source,title);
  return cached?.metadata?{...cached,cached:true}:readPrivateAliasPage(source,title);
}

async function cachedSeries(account,roots) {
  if (!roots.length) return [];
  await loadPrivateAliasCache();
  const allowed=new Set();
  for (const origin of new Set(roots.map(root=>root.source.origin))) {
    if (await hasReaderGrant(origin).catch(()=>false)) allowed.add(origin);
  }
  const owner=accountKey(account);
  return roots.map(({source,title})=>allowed.has(source.origin)?privateAliasCache(owner,source,title):null);
}

// Keep a previous series lookup separate from account authorization. Cache
// hits still need a new Website save and independent owner readback. Do not
// treat a warm capture as a renewal of the original metadata's expiry.
export function reusableSeries(rows,requested,now=Date.now()) {
  const byRoot=new Map(), wanted=new Set(requested);
  for (const {root,sourceEvidence:evidence,acquiredAt,lookupRoots} of rows) {
    if (!Number.isSafeInteger(acquiredAt)||acquiredAt>now||now-acquiredAt>=privateMetadataTtl||
        !evidence?.metadata?.title||!Array.isArray(evidence.aliases)||!Array.isArray(lookupRoots)||
        mangaKLocator(webUrl(root)??{})?.root!==root) continue;
    for (const original of lookupRoots) {
      if (!wanted.has(original)) continue;
      const previous=byRoot.get(original);
      if (previous===null||previous&&previous.root!==root) byRoot.set(original,null);
      else if (!previous||acquiredAt>previous.acquiredAt) byRoot.set(original,{root,evidence,acquiredAt});
    }
  }
  return requested.map(root=>byRoot.get(root)??null);
}

async function cachedConversion(account,roots) {
  if (!roots.length||!chrome.webRequest?.onHeadersReceived||!await hasReaderGrant(mangaK).catch(()=>false)) return [];
  const prefix=jobKey(account)+'|source|';
  const sources=await transaction(['settings'],'readonly',stores=>stores('settings').prefixed(prefix));
  return reusableSeries(sources,roots.map(item=>item.source.url));
}

function enforceBatchLimit(payload) {
  if (payload.captures.length>1000 || new TextEncoder().encode(JSON.stringify(payload)).length>4*1024*1024) {
    throw new Error('This reading library exceeds the Website batch limit of 1,000 captures or 4 MiB. Your library remains local.');
  }
}

export async function planReadingCaptures(account,allowProviders,migrateMangaK,revision,archiveId,onlyUrls,{vizActionRead=false}={}) {
  const owner=accountKey(account), settings=await get('settings','preferences');
  const rules=privateRulesForAccount(settings,owner), captures=new Map();
  const roots=[], rootIndices=new Map();
  let omitted=0;
  for (const entry of await all('entries')) {
    if (entry.kind!=='reading'||!visibleToAccount(entry,owner)||entry.account?.deleted) continue;
    const progress=entry.progress??{}, refs=new Map((entry.references??[])
      .filter(ref=>(!onlyUrls||onlyUrls.has(ref.url))&&(!archiveId||ref.captures?.some(item=>item.sourceScanId===archiveId))).map(ref=>[ref.url,ref]));
    if (archiveId&&!refs.size) continue;
    const selected=new Set();
    const sources=privateAliasSources(entry,settings,owner,{includeLinked:true}).filter(source=>source.kind==='mangak'&&!source.mapped);
    for (const value of new Set([progress.resumeUrl,entry.resumeCandidate?.url,...refs.keys()])) {
      const url=urlFor(value);
      if (!url || !refs.has(value)) continue;
      if (url.origin===mangaBuddy && !migrateMangaK) continue;
      const locator=migrateMangaK && mangaKLocator(url);
      if (migrateMangaK && [mangaK,mangaBuddy].includes(url.origin) && !locator) continue;
      const identify = raw=>{
        if (!locator) return describe(raw,null,rules,{allowAliases:false});
        const rewritten=mangaKResume(raw,locator.root);
        return [describe(rewritten,null,rules,{allowAliases:false}),describe(raw,null,rules),describeMangaKCapture(webUrl(raw))]
          .find(candidate=>candidate?.kind==='reading'&&entry.identities?.includes(candidate.key));
      };
      const parsed=identify(value);
      if (parsed?.kind!=='reading'||!entry.identities?.includes(parsed.key)) continue;
      const identity=url.origin+'|'+parsed.key;
      if (selected.has(identity)) continue;
      const series=parsed.sourceSeriesId??parsed.key.split(':').at(-1);
      const sourcePage=locator ? {kind:'mangak',origin:mangaK,url:locator.root,slug:new URL(locator.root).pathname.slice(1)} :
        sources.find(source=>source.origin===url.origin && source.slug===series);
      const stored=entry.readingMetadata;
      const otherEvidence=url.origin!=='https://mangak.io' && stored?.origin===url.origin&&stored.series===series ?
        {metadata:stored,creators:stored.creators,aliases:stored.aliases} : null;
      const metadata=locator ? null : publicMetadata(entry,otherEvidence,revision);
      if (!metadata && !sourcePage) continue;
      let rootIndex;
      if (sourcePage) {
        if (!rootIndices.has(sourcePage.url)) {
          rootIndices.set(sourcePage.url,roots.length);
          roots.push({source:sourcePage,title:entry.title});
        }
        rootIndex=rootIndices.get(sourcePage.url);
      }
      selected.add(identity);
      const active=value===progress.resumeUrl;
      const ref=refs.get(value);
      const current=active && safeChapter(progress.current) ? progress.current :
        parsed.displayChapter ?? (parsed.sourceEpisodeId ? null : ref.chapter??parsed.chapter);
      const resumeChapter=safeChapter(current)?current:undefined;
      const completedChapter=active&&safeChapter(progress.completed)?progress.completed:undefined;
      const observed=active&&typeof progress.lastRead==='string'&&Number.isFinite(Date.parse(progress.lastRead))?
        new Date(progress.lastRead).toISOString():undefined;
      const pattern=parsed.rule?.path ?? (parsed.key.startsWith('reading:viz:')?'viz-shonen-jump':null);
      const source={resumeUrl:value};
      if (pattern && exactResumeDestination({url:value,chapter:resumeChapter,source:{origin:url.origin,series,pattern}})) {
        Object.assign(source,{series,chapterPattern:pattern});
      }
      // Keep every position from another reader, even if that provider's
      // URL grammar cannot represent multiple observations on the Website.
      // Plain resume rows can only confirm the single submitted position.
      let localSource;
      if (!locator&&archiveId) {
        const originals=[...refs.values()].flatMap(ref=>{
          const other=urlFor(ref.url), identified=other?.origin===url.origin&&identify(ref.url);
          if (!identified||identified.key!==parsed.key) return [];
          const chapter=identified.displayChapter??(identified.sourceEpisodeId?null:ref.chapter??identified.chapter);
          const captured=ref.captures?.find(item=>item.sourceScanId===archiveId)?.capturedAt;
          return [{url:ref.url,chapter:safeChapter(chapter)?chapter:undefined,
            observedAt:Number.isFinite(Date.parse(captured))?captured:undefined}];
        });
        const queryAllowed=url=>!url.search||vizActionRead&&pattern==='viz-shonen-jump'&&url.search==='?action=read';
        const eligible=position=>position.observedAt&&queryAllowed(new URL(position.url))&&
          exactResumeDestination({...position,source:{origin:url.origin,series,pattern}});
        const observed=revision&&source.chapterPattern&&originals.length>1&&queryAllowed(url)?
          originals.filter(eligible).map(item=>({resumeUrl:item.url,resumeChapter:item.chapter,observedAt:item.observedAt})):[];
        if (observed.some(item=>item.resumeUrl===value)) source.observations=observed;
        else {
          const current=originals.find(item=>item.url===value);
          if (current) delete current.observedAt;
        }
        localSource={entryIds:[entry.id],originals,observations:originals.map(({url,chapter})=>({url,chapter})),
          ...(!active&&observed.length>1&&!furthestObservation(observed)&&{resumeChoiceNeeded:true})};
      }
      const sourceKey=await digest([url.origin,parsed.key]);
      if (!captures.has(sourceKey)) captures.set(sourceKey,{rootIndex,entryTitle:entry.title,
        ...(localSource&&{localSource}),
        ...(locator&&{locator,pattern,active,entryId:entry.id,observations:[...refs.values()].flatMap(ref=>{
          const other=urlFor(ref.url);
          if (!other || mangaKLocator(other)?.root!==locator.root || other.origin!==url.origin ||
              identify(ref.url)?.key!==parsed.key) return [];
          return [{url:ref.url,...(safeChapter(ref.chapter)&&{chapter:ref.chapter}),
            observedAt:ref.captures?.find(item=>(!archiveId||item.sourceScanId===archiveId)&&Number.isFinite(Date.parse(item.capturedAt)))?.capturedAt??entry.createdAt}];
        })}),
        rating:Number.isFinite(entry.rating)&&entry.rating>=0&&entry.rating<=10?entry.rating:undefined,
        row:{sourceKey,...metadata,source,progress:{resumeChapter,completedChapter,observedAt:observed}}});
    }
    if (!selected.size) omitted++;
  }
  const rows=[...captures.values()];
  if (!revision) enforceBatchLimit({allowProviders,captures:rows.map(item=>item.row)});
  return {rows,roots,omitted};
}

function returnedReadingStates(job) {
  const receipts=[job.receipt,...(job.completedParts??[]).map(part=>part.receipt),
    ...(job.deferredParts??[]).map(part=>part.receipt)].filter(receipt=>receipt?.counts);
  if (!receipts.length) return;
  const counts={queued:0,deferred:0,linked:0,tentative:0,review:0};
  for (const receipt of receipts) {
    for (const state of Object.keys(counts)) counts[state]+=receipt.counts[state]??0;
  }
  return counts;
}

const publicJob = job => job&&({batchId:job.batchId,omitted:job.omitted,receipt:job.receipt,allowProviders:job.allowProviders,
  returnedStates:returnedReadingStates(job),
  savedWorkRevision:job.revision,
  incremental:job.incremental===true,
  migration:job.migration,finished:job.finished===true,
  archiveId:job.archiveId,paused:job.paused===true,verifiedCount:job.verifiedCount,
  verifiedCaptures:(job.verifiedCount??0)+(job.completedParts??[]).reduce((count,part)=>count+(part.receipt.total??0),0)+
    (job.deferredParts??[]).reduce((count,part)=>count+(part.verifiedCount??0),0)+
    Object.keys(job.partialVerified??{}).length,
  completedParts:job.completedParts?.map(part=>part.receipt),
  deferredParts:job.deferredParts?.map(part=>part.receipt),
  evidence:job.evidence,retryAt:nextReadingRetry(job),error:job.error,saved:job.saved===true,
  scan:job.scan&&{completed:job.scan.cursor,total:job.scan.total,stopped:job.scan.stopped,phase:job.scan.phase,
    ...(job.pacing?.adaptive&&job.scan.phase==='conversion'&&{adaptive:true})}});

export async function readReadingJob(account) { return publicJob(await get('settings',jobKey(account))); }

export async function beginReadingJob(account,allowProviders,migrateMangaK=false,archiveId,negotiated) {
  const id=jobKey(account), existing=await get('settings',id);
  if (archiveId&&existing?.archiveId===archiveId) {
    if (existing.paused) await put('settings',{...existing,paused:false});
    return readReadingJob(account);
  }
  if (archiveId&&existing&&!existing.saved&&!existing.finished) throw new Error('Finish the pending reading sync before starting a new capture.');
  if (existing&&!existing.saved&&!existing.finished) return publicJob(existing);
  if (Math.max(Date.parse(existing?.retryAt)||0,Date.parse(existing?.readerRetryAt)||0)>Date.now()) return publicJob(existing);
  const capabilities=negotiated??await readSavedWorkCapabilities(account);
  const revision=capabilities?.readingBatch===true?1:undefined;
  const exactObservations=capabilities?.readingProgress?.revision===1;
  const vizActionRead=exactObservations&&capabilities.readingProgress.vizActionRead===true;
  const plan=await planReadingCaptures(account,allowProviders,migrateMangaK,revision,archiveId,undefined,{vizActionRead});
  if (!plan.rows.length) throw new Error('There are no eligible reading captures. Add tabs or import a session first.');
  const hash=await digest({plan,revision,archiveId,exactObservations,allowProviders:allowProviders===true});
  if (existing?.saved&&existing.hash===hash) return publicJob(existing);
  const converting=plan.rows.some(item=>item.locator);
  const pacing=await readReaderPacing(account.origin);
  const httpAudit=converting&&isLoopbackWebsite(account.origin)&&
    (await get('settings','reading-http-audit'))?.enabled===true;
  const cached=httpAudit?[]:converting?await cachedConversion(account,plan.roots):await cachedSeries(account,plan.roots);
  const pendingRoots=plan.roots.flatMap((_,i)=>(converting?cached[i]:cached[i]?.metadata)?[]:[i]);
  const reused=plan.roots.length-pendingRoots.length;
  const job={id,key:crypto.randomUUID(),hash,revision,exactObservations,archiveId,omitted:plan.omitted,allowProviders:allowProviders===true,evidence:{},
    pacing,readbackLimit:readbackLimit(capabilities),...(httpAudit&&{httpAudit:true}),
    ...(revision&&exactObservations&&archiveId&&converting&&{incremental:true}),
    scan:{cursor:0,total:pendingRoots.length,attempts:0,retries:0,...(converting&&newMigrationScan())}};
  if (job.incremental) job.scan.key=job.key;
  if (reused) job.evidence['cache-reused']=reused;
  if (converting) for (const [index,hit] of cached.entries()) {
    if (hit) job.scan.checked[plan.roots[index].source.url]={status:'resolved',root:hit.root,acquiredAt:hit.acquiredAt};
  }
  await transaction(['settings'],'readwrite',async stores=>{
    const table=stores('settings');
    await table.put({...plan,pendingRoots,id:planId(job)});
    await Promise.all(cached.flatMap((result,i)=>!(converting?result:result?.metadata)?[]:[table.put(converting?
      {id:migrationResultId(job,result.root),evidence:result.evidence}:{id:resultId(job,i),result})]));
    await table.put(job);
  });
  return publicJob(job);
}

export const retryableCapture=new Set(['network-error','timeout','blocked','unavailable','permission-needed','unchecked-after-block']);

// Never resubmit accepted rows to retry an acquisition failure.
export async function retryFailedCaptures(account,archiveId) {
  const job=await get('settings',jobKey(account));
  if (!job?.incremental || job.archiveId!==archiveId || !(job.finished||job.saved)) {
    throw new Error('Wait for the current reading sync to finish.');
  }
  if (due(job.readerRetryAt)>Date.now()) throw new Error('Wait for the reader cooldown to end.');
  const urls=new Set(Object.entries(job.captureDispositions??{}).filter(([url,reason])=>
    retryableCapture.has(reason)&&!job.captureLinks?.[url]).map(([url])=>url));
  if (!urls.size) throw new Error('No failed reader requests are eligible for retry.');
  const plan=await planReadingCaptures(account,job.allowProviders,true,job.revision,archiveId,urls);
  if (!plan.roots.length) throw new Error('The original sources need manual review.');
  if (job.batchId) {
    (job.completedParts??=[]).push({receipt:job.receipt,expected:job.expected});
    startReadingPart(job);
  }
  const key=crypto.randomUUID();
  Object.assign(job,{key,finished:false,saved:false,paused:false,omitted:plan.omitted,
    scan:{key,cursor:0,total:plan.roots.length,attempts:0,retries:0,...newMigrationScan()}});
  await transaction(['settings'],'readwrite',async stores=>{
    await stores('settings').put({...plan,id:planId(job)});
    await stores('settings').put(job);
  });
  return publicJob(job);
}

export async function pauseReadingJob(account,archiveId) {
  const job=await get('settings',jobKey(account));
  if (!job || job.archiveId!==archiveId || job.saved || job.finished) return publicJob(job);
  job.paused=true;
  await put('settings',job);
  return publicJob(job);
}

function newMigrationScan() {
  return {phase:'conversion',combined:true,checked:{},chain:[],sourceRequestMs:0,pacingWaitMs:0};
}

// Only rank positions inside an already resolved series. Keep every original URL.
export function furthestObservation(events) {
  const positions=[...events].filter(event=>event.resumeChapter);
  let best=positions[0];
  for (const event of positions.slice(1)) {
    const order=compareChapters(event.resumeChapter,best.resumeChapter);
    if (order===null) return null;
    if (order>0) best=event;
  }
  if (!best || positions.some(event=>compareChapters(event.resumeChapter,best.resumeChapter)===0 &&
      event.resumeUrl!==best.resumeUrl)) return null;
  return best;
}

async function resolveMangaKCaptures(plan,job) {
  const scan=job.scan;
  const rows=[], groups=new Map(), failures={};
  const occurrences=job.archiveId?{}:null;
  let converted=0, current=0, collisions=0, resumeChoices=0;
  for (const item of plan.rows) {
    if (!item.locator) { rows.push(item); continue; }
    const result=scan.checked[item.locator.root];
    const value=result?.root && mangaKResume(item.row.source.resumeUrl,result.root);
    if (!value) {
      const state=result?.status??(scan.stopReason==='reader-request-budget'?'unchecked-after-budget':'unchecked-after-block');
      failures[state]=(failures[state]??0)+1;
      if (occurrences) for (const {url} of item.observations??[]) occurrences[url]=state;
      job.omitted++;
      continue;
    }
    if (item.locator.legacy) converted++; else current++;
    const group=groups.get(result.root)??[];
    group.push({item,value});
    groups.set(result.root,group);
  }
  for (const [root,group] of groups) {
    collisions+=group.length-1;
    if (scan.stopped&&!job.revision&&!job.pacing?.adaptive?.maxRequests) {
      job.omitted+=group.length;
      continue;
    }
    const observed=new Map(), events=new Map();
    for (const candidate of group) {
      for (const observation of candidate.item.observations??[]) {
        const url=mangaKResume(observation.url,root);
        if (!url) continue;
        observed.set(JSON.stringify([url,observation.chapter]),{url,chapter:observation.chapter});
        const timestamp=Date.parse(observation.observedAt);
        const event={resumeUrl:url,resumeChapter:observation.chapter??null,
          observedAt:new Date(Number.isFinite(timestamp)?timestamp:0).toISOString()};
        events.set(JSON.stringify(event),event);
      }
    }
    const explicit=group.filter(candidate=>candidate.item.active);
    const options=explicit.length ? explicit : group.filter(candidate=>candidate.item.row.progress.resumeChapter);
    const exactChapters=new Set([...events.values()].filter(event=>event.resumeChapter).map(event=>event.resumeUrl));
    const furthest=!explicit.length && exactChapters.size>1 && furthestObservation(events.values());
    const agrees=furthest || (!job.archiveId||explicit.length||exactChapters.size<2) &&
      (!options.length||options.every(candidate=>candidate.value===options[0].value &&
        JSON.stringify(candidate.item.row.progress)===JSON.stringify(options[0].item.row.progress)));
    if (!agrees) resumeChoices++;
    const {item,value}=furthest ? {item:group[0].item,value:furthest.resumeUrl} :
      agrees ? options[0]??group[0] : {item:group[0].item,value:root};
    const progress=furthest ? {resumeChapter:furthest.resumeChapter} : agrees ? item.row.progress : {};
    const series=new URL(root).pathname.slice(1);
    const source={resumeUrl:value};
    if (exactResumeDestination({url:value,chapter:progress.resumeChapter,source:{origin:mangaK,series,pattern:item.pattern}})) {
      Object.assign(source,{series,chapterPattern:item.pattern});
    }
    if (job.revision) {
      // Older saved-work servers only accept bare paths as observation events.
      const canSend=url=>{const parsed=new URL(url); return job.exactObservations||!parsed.search&&!parsed.hash;};
      if (canSend(value)) {
        Object.assign(source,{series,observations:[...events.values()].filter(event=>canSend(event.resumeUrl))});
      }
      const retainedOnly=events.size-(source.observations?.length??0);
      if (retainedOnly) job.evidence['exact-links-kept-local']=(job.evidence['exact-links-kept-local']??0)+retainedOnly;
    }
    const rating=group.every(candidate=>candidate.item.rating===item.rating)?item.rating:undefined;
    const sourceKey=await digest([mangaK,'reading:mangak.io:'+series.toLowerCase()]);
    if (occurrences) for (const candidate of group) {
      for (const {url} of candidate.item.observations??[]) occurrences[url]='metadata-acquired';
    }
    rows.push({...item,rating,root,
      localSource:{root,entryIds:[...new Set(group.map(candidate=>candidate.item.entryId))],
        observations:[...observed.values()],originals:group.flatMap(candidate=>candidate.item.observations??[]),
        ...(agrees?{}:{resumeChoiceNeeded:true})},
      row:{...item.row,sourceKey,source,progress}});
  }
  job.migration={converted,alreadyCurrent:current,canonicalCollisions:collisions,resumeChoices,failures,
    ...(scan.stopped&&{captureStopped:true,stopReason:scan.stopReason}),
    requests:scan.attempts,titleRedirects:scan.titleRedirects??0,sourceRequestMs:scan.sourceRequestMs,pacingWaitMs:scan.pacingWaitMs,
    elapsedMs:Date.now()-scan.startedAt,...(scan.measurements&&{measurements:scan.measurements,
      backoffWaitMs:scan.backoffWaitMs,rateLimitWaitMs:scan.rateLimitWaitMs})};
  if (occurrences) job.captureDispositions={...job.captureDispositions,...occurrences};
  return rows;
}

async function finishReadingPayload(table,job,captures,ratings) {
  if (job.incremental) {
    enqueueReadingParts(job,readingPayloadParts(captures,job.allowProviders));
    delete job.scan;
    job.saved=Boolean(job.completedParts?.length)&&!hasPendingParts(job);
    job.finished=!job.saved&&!hasPendingParts(job);
    await table.put(job);
    await table.delete(planId(job));
    return;
  }
  if (!captures.length) {
    if (!job.migration) throw new Error('No reading captures could be prepared.');
    await table.put({...job,finished:true,scan:undefined,retryAt:job.readerRetryAt});
  } else {
    const parts=job.revision ? readingPayloadParts(captures,job.allowProviders) : [{allowProviders:job.allowProviders,captures}];
    const [payload,...remaining]=parts;
    enforceBatchLimit(payload);
    await table.put({...job,payload,ratings,expected:job.revision?expectedSources(payload):undefined,
      remainingUploads:remaining.map(payload=>({payload,key:crypto.randomUUID()})),scan:undefined,retryAt:undefined});
  }
  await table.delete(planId(job));
}

function expectedSources(payload) {
  return Object.fromEntries(payload.captures.map(({sourceKey,source,progress})=>[sourceKey,{source,progress}]));
}

function startReadingPart(job,part) {
  Object.assign(job,{payload:undefined,batchId:undefined,receipt:undefined,retryAt:undefined,verifiedCount:0,activeUpload:undefined,
    readOffset:undefined,missingOffset:undefined,failures:undefined,error:undefined,
    expected:part?.payload ? expectedSources(part.payload) : undefined},part);
}

function enqueueReadingParts(job,parts) {
  const uploads=parts.map(payload=>({payload,key:crypto.randomUUID()}));
  if (!hasUpload(job)&&uploads.length) startReadingPart(job,uploads.shift());
  if (uploads.length) (job.remainingUploads??=[]).push(...uploads);
}

async function storeReadingSource(table,job,item,evidence,early=false) {
  if (!item.localSource) return item.row;
  if (job.archiveId) {
    for (const {url,chapter,observedAt} of item.localSource.originals) {
      (job.captureLinks??={})[url]={sourceKey:item.row.sourceKey,chapter:chapter??null,observedAt,
        normalized:item.root?mangaKResume(url,item.root):url};
    }
  }
  const id=job.id+'|source|'+item.row.sourceKey;
  const previous=await table.get(id);
  const keep=(earlier,current)=>[...new Map([...earlier,...current]
    .map(observation=>[JSON.stringify([observation.url,observation.chapter]),observation])).values()];
  const submission=previous?.earlySubmission;
  const submitted=submission&&submission.scanKey===job.scan?.key ? submission : undefined;
  const observationEvents=item.row.source.observations??[];
  const lookupRoots=[...new Set(item.localSource.originals.map(({url})=>mangaKLocator(webUrl(url)??{})?.root)
    .filter(root=>root&&job.scan?.checked?.[root]?.root===item.root))];
  const acquiredAt=lookupRoots.length?Math.min(...lookupRoots.map(root=>job.scan.checked[root].acquiredAt)):undefined;
  const priorChoices=previous?.resumeChoiceNeeded&&previous?.archiveId===job.archiveId;
  await table.put({...previous,...item.localSource,id,archiveId:job.archiveId,sourceEvidence:evidence,observationEvents,lookupRoots,acquiredAt,
    resumeChoiceNeeded:Boolean(priorChoices||item.localSource.resumeChoiceNeeded),
    entryIds:[...new Set([...(previous?.entryIds??[]),...item.localSource.entryIds])],
    observations:keep(previous?.observations??[],item.localSource.observations),
    originals:keep(previous?.originals??[],item.localSource.originals.map(link=>({...link,archiveId:job.archiveId}))),
    ...(early&&{earlySubmission:{scanKey:job.scan.key,source:item.row.source,progress:item.row.progress}})});
  if (!submitted || early) return item.row;
  // A later redirect may attach to a root already handed off. Append observations
  // under the same source identity and leave its saved position alone.
  const sent=new Set((submitted.source.observations??[]).map(observedKey));
  const additional=observationEvents.filter(event=>!sent.has(observedKey(event)));
  return additional.length ? {...item.row,source:{...submitted.source,observations:additional},progress:submitted.progress} : null;
}

function canQueueDirect(job) {
  const scan=job.scan, published=scan?.earlyRoots?.length??0;
  if (!scan||scan.stopped||scan.cursor===scan.total) return false;
  const ready=scan.cursor+(job.evidence?.['cache-reused']??0)-published;
  return ready>=(published?incrementalPartSize:1);
}
async function queueDirectReadingCaptures(job,plan) {
  if (!canQueueDirect(job)) return false;
  const scan=job.scan;
  const published=new Set(scan.earlyRoots);
  const allByRoot=Map.groupBy(plan.rows.filter(item=>item.locator),
    item=>(scan.checked[item.locator.root]?.root??item.locator.root).toLowerCase());
  const candidates=[];
  for (const item of plan.rows) {
    const locator=item.locator;
    if (!locator || locator.root!==locator.root.toLowerCase() || published.has(locator.root) ||
        scan.checked[locator.root]?.root!==locator.root || allByRoot.get(locator.root)?.length!==1) continue;
    const chapters=new Set(item.observations.filter(event=>event.chapter).map(event=>event.url));
    if (chapters.size>1) continue;
    candidates.push(item);
    if (candidates.length===incrementalPartSize) break;
  }
  // Publish the first usable capture promptly. Subsequent parts amortize
  // stage, process and receipt requests; the final pass drains any remainder.
  if (!candidates.length||scan.earlyRoots?.length&&candidates.length<incrementalPartSize) return false;
  const probe={...job,evidence:{},omitted:0};
  const rows=await resolveMangaKCaptures({rows:candidates},probe);
  return transaction(['settings'],'readwrite',async stores=>{
    const table=stores('settings'), captures=[];
    for (const item of rows) {
      const evidence=(await table.get(migrationResultId(job,item.root)))?.evidence;
      const metadata=evidence&&publicMetadata({title:item.entryTitle},evidence,job.revision);
      if (!metadata) continue;
      captures.push({...await storeReadingSource(table,job,item,evidence,true),...metadata});
      (scan.earlyRoots??=[]).push(item.root);
    }
    if (!captures.length) return false;
    enqueueReadingParts(job,readingPayloadParts(captures,job.allowProviders));
    await table.put(job);
    return true;
  });
}

async function convertReadingJob(job,plan) {
  // Any in-progress pre-upload HEAD-only checkpoint has no response body to reuse.
  if (!job.scan.combined) job.scan={...job.scan,...newMigrationScan(),cursor:0,attempts:0};
  const scan=job.scan;
  scan.startedAt??=Date.now();
  const queuedBackoff=scan.scheduledBackoffMs??0;
  scan.pacingWaitMs+=(scan.scheduledWaitMs??0)-queuedBackoff;
  scan.backoffWaitMs=(scan.backoffWaitMs??0)+queuedBackoff;
  scan.rateLimitWaitMs=(scan.rateLimitWaitMs??0)+(scan.scheduledRateLimit?queuedBackoff:0);
  scan.scheduledWaitMs=0;
  scan.scheduledBackoffMs=0;
  scan.scheduledRateLimit=false;
  // Budget at most one extra canonical-page request per distinct original
  // when the reader itself supplied an ID-bearing same-site redirect.
  const allowance=Math.min(scan.titleRedirects??0,job.pacing?.adaptive?.titleRedirectLimit??0,scan.total);
  if (job.pacing?.adaptive?.maxRequests && scan.attempts>=job.pacing.adaptive.maxRequests+allowance && scan.cursor<scan.total) {
    scan.stopped=true;
    scan.stopReason??='reader-request-budget';
  }
  if (scan.cursor===scan.total||scan.stopped) {
    const rows=await resolveMangaKCaptures(plan,job);
    const evidenceRoots=new Set(Object.values(scan.checked).flatMap(result=>result.root?[result.root]:[]));
    await transaction(['settings'],'readwrite',async stores=>{
      const table=stores('settings');
      const captures=[], ratings=[];
      for (const item of rows) {
        const evidence=item.root && (await table.get(migrationResultId(job,item.root)))?.evidence;
        const metadata=item.root ? evidence && publicMetadata({title:item.entryTitle},evidence,job.revision) : {};
        if (!metadata) { job.omitted++; continue; }
        const row=await storeReadingSource(table,job,item,evidence);
        if (!row) continue;
        captures.push({...row,...metadata});
        if (item.rating!==undefined) ratings.push({sourceKey:item.row.sourceKey,rating:item.rating});
      }
      if (job.pacing?.adaptive?.maxRequests) await table.put({id:job.id+'|source-audit',
        roots:plan.roots.map(({source})=>({root:source.url,result:scan.checked[source.url]??null})),
        evidence:await Promise.all([...evidenceRoots].map(async root=>{
          const evidence=(await table.get(migrationResultId(job,root)))?.evidence;
          return {root,fields:evidence?{title:Boolean(evidence.metadata?.title),aliases:evidence.aliases.length,
            authors:evidence.metadata?.authors?.length,artists:evidence.metadata?.artists?.length,
            medium:Boolean(evidence.metadata?.kind),summary:Boolean(evidence.metadata?.summary)}:null};
        }))});
      await finishReadingPayload(table,job,captures,ratings);
      await Promise.all([...evidenceRoots].map(root=>table.delete(migrationResultId(job,root))));
    });
    return publicJob(await get('settings',job.id));
  }
  const initial=plan.roots[plan.pendingRoots?.[scan.cursor]??scan.cursor].source.url;
  const next=scan.chain.at(-1)??initial;
  const cached=scan.checked[next];
  const adaptive=job.pacing?.adaptive;
  const scheduled=due(job.incremental?scan.retryAt:job.retryAt);
  const sample=adaptive&&!cached ? {headersMs:0,bodyMs:0,parseMs:0,persistMs:0,lagMs:0,
    wakeLateMs:scheduled?Math.max(0,Date.now()-scheduled):0} : undefined;
  const raw=job.httpAudit&&!cached?{url:next,method:'GET',startedAt:new Date().toISOString(),parts:[]}:undefined;
  if (sample) {
    // Reserve through the request deadline plus the interval. A worker that
    // disappears in flight cannot restart the same root at an earlier rate.
    const reserved=Date.now(), reservationStarted=performance.now();
    const interval=scan.intervalMs??adaptive.initialIntervalMs;
    setScanRetry(job,new Date(reserved+8000+interval).toISOString());
    await put('settings',job);
    if (Date.now()-reserved>=1000) return publicJob(job);
    sample.persistMs=performance.now()-reservationStarted;
  }
  const started=Date.now();
  const result=cached ?? await captureMangaKRoot(next,sample,raw);
  if (!cached && result.status!=='permission-needed') {
    scan.attempts++;
    scan.sourceRequestMs+=Date.now()-started;
  }
  const transient=['network-error','timeout'].includes(result.status);
  const throttle=result.status==='blocked'&&result.http===429;
  const retryThrottle=adaptive&&throttle&&!scan.usedThrottleRetry;
  if (adaptive) scan.transientStreak=transient?(scan.transientStreak??0)+1:0;
  const sustained=adaptive&&scan.transientStreak>=3;
  const retryTransient=adaptive&&transient&&!scan.retries&&!sustained;
  if (retryThrottle) scan.usedThrottleRetry=true;
  if (retryTransient) scan.retries=1;
  const retry=retryThrottle||retryTransient;
  if (result.status==='redirect' && [initial,...scan.chain].includes(result.root)) result.status='redirect-loop';
  if (result.status==='redirect' && scan.chain.length>=3) result.status='redirect-limit';
  if (!retry) {
    scan.retries=0;
    if (result.status==='redirect') {
      if (result.root.startsWith(mangaK+'/titles/')&&!scan.chain.some(url=>url.startsWith(mangaK+'/titles/'))&&
          !scan.checked[result.root]) scan.titleRedirects=(scan.titleRedirects??0)+1;
      scan.chain.push(result.root);
    }
    else {
      const finalized={status:result.status,...(result.status==='resolved'&&{root:result.root,acquiredAt:result.acquiredAt??Date.now()})};
      for (const url of [initial,...scan.chain]) scan.checked[url]=finalized;
      scan.chain=[];
      scan.cursor++;
    }
  }
  const shouldStop=!retry&&(sustained||['blocked','permission-needed'].includes(result.status));
  if (shouldStop) {
    scan.stopped=true;
    scan.stopReason=sustained?'sustained-network-errors':result.status;
    if (result.status==='blocked') job.readerRetryAt=new Date(readerBackoffDue(result.retryAfter,Date.now())).toISOString();
  }
  if (sample) {
    const ready=performance.now();
    await new Promise(resolve=>setTimeout(resolve,0));
    sample.lagMs=performance.now()-ready;
    sample.transient=transient||throttle;
  }
  await transaction(['settings'],'readwrite',async stores=>{
    const table=stores('settings');
    const persistStarted=sample&&performance.now();
    if (raw) {
      const {parts,...headers}=raw;
      await table.put({id:httpAuditId(job,scan.attempts),...headers,finishedAt:new Date().toISOString(),
        body:new Blob(parts),result:result.status,...(result.root&&{destination:result.root})});
    }
    if (result.evidence) await table.put({id:migrationResultId(job,result.root),evidence:result.evidence});
    let localYieldMs=0;
    if (sample) {
      sample.persistMs+=performance.now()-persistStarted;
      const {intervalMs,networkPressure,localPressure,localYieldMs:yieldMs}=adaptReaderInterval(job.pacing,scan.intervalMs,sample);
      localYieldMs=yieldMs;
      scan.intervalMs=intervalMs;
      const totals=scan.measurements??={samples:0,pressureEvents:0,throttleRetries:0,transientRetries:0,
        headersMs:0,bodyMs:0,parseMs:0,persistMs:0,maxLagMs:0};
      totals.samples++;
      totals.pressureEvents+=Number(networkPressure||localPressure);
      totals.networkPressureEvents=(totals.networkPressureEvents??0)+Number(networkPressure);
      totals.localPressureEvents=(totals.localPressureEvents??0)+Number(localPressure);
      totals.wakeLateMs=(totals.wakeLateMs??0)+sample.wakeLateMs;
      totals.maxWakeLateMs=Math.max(totals.maxWakeLateMs??0,sample.wakeLateMs);
      totals.throttleRetries+=Number(Boolean(retryThrottle));
      totals.transientRetries+=Number(Boolean(retryTransient));
      for (const field of ['headersMs','bodyMs','parseMs','persistMs']) totals[field]+=sample[field];
      totals.maxLagMs=Math.max(totals.maxLagMs,sample.lagMs);
      totals.finalIntervalMs=intervalMs;
    }
    const completed=Date.now();
    const hasNext=!cached&&!shouldStop&&scan.cursor<scan.total;
    const cadence=hasNext ? Math.max(completed+localYieldMs,
      readerPacingDue(job.pacing??defaultReaderPacing,scan.attempts,sample?.requestStartedAt??started,completed,scan.intervalMs)) : 0;
    const backoff=hasNext ? Math.max(transient?completed+readerNetworkRetryMs:0,
      retryThrottle?readerBackoffDue(result.retryAfter,completed):0) : 0;
    const due=Math.max(cadence,backoff);
    setScanRetry(job,due?new Date(due).toISOString():undefined);
    const now=Date.now();
    scan.scheduledWaitMs=Math.max(0,due-now);
    if (adaptive) {
      scan.scheduledBackoffMs=Math.max(0,backoff-Math.max(cadence,now));
      scan.scheduledRateLimit=Boolean(retryThrottle);
    }
    await table.put(job);
  });
  if (job.incremental) await queueDirectReadingCaptures(job,plan);
  return publicJob(job);
}

async function scanReadingJob(job,account,plan) {
  plan??=await get('settings',planId(job));
  if (!plan) throw new Error('The local scan checkpoint is missing.');
  if (job.scan.phase==='conversion') return convertReadingJob(job,plan);
  const scan=job.scan, index=plan.pendingRoots?.[scan.cursor]??scan.cursor;
  if (scan.cursor===scan.total||scan.stopped) {
    const probes=await transaction(['settings'],'readwrite',async stores=>{
      const table=stores('settings');
      const results=await Promise.all(plan.roots.map((_,i)=>table.get(resultId(job,i))));
      const captures=[], ratings=[];
      for (const item of plan.rows) {
        const {row,rootIndex,entryTitle,rating}=item;
        const found=results[rootIndex]?.result;
        const metadata=found?.metadata ? publicMetadata({title:entryTitle,aliases:row.aliases},found,job.revision) : row.title ? {} : null;
        if (!metadata) {
          job.omitted++;
          continue;
        }
        if (job.archiveId) await storeReadingSource(table,job,item,found);
        captures.push({...row,...metadata});
        if (rating!==undefined) ratings.push({sourceKey:row.sourceKey,rating});
      }
      await finishReadingPayload(table,job,captures,ratings);
      await Promise.all(results.flatMap((row,i)=>row?[table.delete(resultId(job,i))]:[]));
      return results.flatMap((row,i)=>row?.capturedAt?[{...plan.roots[i],result:row.result,time:row.capturedAt}]:[]);
    });
    await rememberPrivateAliasMetadata(accountKey(account),probes);
    return readReadingJob(account);
  }

  const started=Date.now();
  const result=await probeSeries(accountKey(account),plan.roots[index]).catch(()=>({status:'network-error'}));
  scan.attempts++;
  const spacedAt=readerPacingDue(job.pacing??defaultReaderPacing,scan.attempts,started,Date.now());
  if ((result.status==='network-error'||result.http>=500&&result.http!==503) && scan.retries===0) {
    scan.retries=1;
    job.retryAt=new Date(Math.max(spacedAt,Date.now()+readerNetworkRetryMs)).toISOString();
    await put('settings',job);
    return publicJob(job);
  }
  const blocked=result.status==='blocked'||result.http===503;
  const status=blocked?'blocked':result.metadata?'captured':
    ['alias-absent','aliases'].includes(result.status)?'metadata-unavailable':result.status;
  job.evidence[status]=(job.evidence[status]??0)+1;
  scan.retries=0;
  scan.cursor++;
  if (blocked) {
    scan.stopped=true;
    job.readerRetryAt=new Date(readerBackoffDue(result.retryAfter,Date.now())).toISOString();
    const skipped=scan.total-scan.cursor;
    if (skipped) job.evidence['not-checked-after-block']=skipped;
  }
  job.retryAt=!scan.stopped&&scan.cursor<scan.total ? new Date(spacedAt).toISOString() : undefined;
  await transaction(['settings'],'readwrite',async stores=>{
    const table=stores('settings');
    if (result.metadata) await table.put({id:resultId(job,index),result,...(!result.cached&&{capturedAt:started})});
    await table.put(job);
  });
  return publicJob(job);
}

export async function advanceReadingJob(account,dispatchUpload) {
  const job=await get('settings',jobKey(account));
  if (job?.incremental) {
    if (job.paused||job.finished||job.saved) return publicJob(job);
    let plan;
    if (!hasUpload(job)&&canQueueDirect(job)) {
      plan=await get('settings',planId(job));
      if (!plan) throw new Error('The local scan checkpoint is missing.');
      if (await queueDirectReadingCaptures(job,plan)) return publicJob(job);
    }
    const now=Date.now();
    if (!hasUpload(job)) {
      const index=job.deferredParts?.findIndex(part=>due(part.retryAt)<=now)??-1;
      if (index>=0) {
        startReadingPart(job,job.deferredParts.splice(index,1)[0]);
        await put('settings',job);
      }
    }
    const scanDue=job.scan&&due(job.scan.retryAt)<=now;
    const uploadDue=hasUpload(job)&&uploadDueAt(job)<=now;
    if (uploadDue&&(!scanDue||!job.preferScan)) {
      job.preferScan=true;
      if (job.receipt?.state==='complete') return confirmReadingJob(account,job);
      if (dispatchUpload) return backgroundReadingUpload(account,job,dispatchUpload);
      return transmitReadingPart(account,job);
    }
    const task=dispatchUpload&&job.partialReads?.find(item=>partialDueAt(job,item)<=now);
    if (task&&(!scanDue||!job.preferScan)) {
      job.preferScan=true;
      return backgroundReadingProof(account,job,task,dispatchUpload);
    }
    if (scanDue) {
      job.preferScan=false;
      return scanReadingJob(job,account,plan);
    }
    return publicJob(job);
  }
  if (!job || job.paused || job.finished || job.receipt?.state==='complete' || Date.parse(job.retryAt)>Date.now()) return publicJob(job);
  if (job.scan) return scanReadingJob(job,account);
  return transmitReadingPart(account,job);
}

async function requestReadingPart(account,{batchId,payload,key}) {
  try {
    if (!batchId&&payload?.captures?.some(({source})=>aniListUrl(source?.resumeUrl)||
        source?.observations?.some(item=>aniListUrl(item.resumeUrl)))) {
      throw Object.assign(new Error('This older capture contains a catalog page. Preview current reader tabs again.'),{status:400});
    }
    const receipt=batchId ? await readingBatchRequest(account,'/'+batchId+'/process',{method:'POST'}) :
      await readingBatchRequest(account,'',{method:'POST',payload,key});
    if (!/^[a-f\d]{24}$/iu.test(receipt?.batchId) || batchId && receipt.batchId!==batchId) {
      throw new Error('The Website did not return a reading batch receipt.');
    }
    return {receipt};
  } catch (error) {
    return {error};
  }
}

async function backgroundReadingUpload(account,job,dispatch) {
  const token=crypto.randomUUID();
  const part={batchId:job.batchId,payload:job.payload,key:job.key};
  // The fetch times out after 25 seconds. Persist the claim so a restarted
  // worker waits before retrying an unacknowledged send under the same key.
  job.activeUpload={token,until:Date.now()+35000};
  await put('settings',job);
  const {origin,token:accessToken}=account;
  dispatch(()=>requestReadingPart({origin,token:accessToken},part),async result=>{
    const current=await get('settings',job.id);
    if (current?.activeUpload?.token!==token) return;
    delete current.activeUpload;
    return settleReadingPart(current,result);
  });
  return publicJob(job);
}

async function transmitReadingPart(account,job) {
  if (job.activeUpload) delete job.activeUpload;
  return settleReadingPart(job,await requestReadingPart(account,job));
}

async function settleReadingPart(job,{receipt,error}) {
  if (receipt) {
    delete job.failures;
    job.batchId=receipt.batchId;
    job.receipt={...receipt,outcomes:undefined};
    if (job.revision===1) recordRowStates(job,receipt);
    job.retryAt=receipt.retryAt ?? (receipt.state==='processing'?new Date(Date.now()+1000).toISOString():undefined);
    delete job.payload;
    delete job.error;
    if (job.incremental&&job.revision===1) {
      if (receipt.state==='complete'&&job.partialReads) job.partialReads=job.partialReads.filter(task=>task.batchId!==receipt.batchId);
      else queuePartialReadingPage(job,receipt);
    }
    if (job.incremental&&receipt.state==='pending'&&receipt.counts?.deferred>0&&receipt.counts.queued===0) {
      // The server owns this batch. Keep its deadline while letting fresh
      // captures stage under their own durable keys.
      const {key,batchId,expected}=job;
      const retryAt=due(job.retryAt)>Date.now()?job.retryAt:new Date(Date.now()+1000).toISOString();
      (job.deferredParts??=[]).push({key,batchId,expected,retryAt,receipt:job.receipt});
      startReadingPart(job,job.remainingUploads?.shift());
    }
  } else {
    recordRetry(job,error);
  }
  await put('settings',job);
  return publicJob(job);
}

const savedId=value=>typeof value==='string'&&/^[a-f0-9]{24}$/u.test(value);
const terminalReadingStates=new Set(['linked','review','tentative']);
const partialKey=(batchId,key)=>batchId+'|'+key;

// A continuation can have an independent retry and a different result.
function recordRowStates(part,page) {
  for (const row of page.outcomes??[]) {
    const expected=part?.expected?.[row.sourceKey];
    if (!expected) continue;
    const {state,reason,resolution,choicesComplete,retryAt}=row;
    expected.result={state,reason,resolution,choicesComplete,retryAt,choiceCount:row.choices?.length};
    if (expected.proof && (expected.proof.trackingId!==row.saved?.trackingId ||
        expected.proof.mediaId!==row.saved?.mediaId || expected.proof.revision<row.saved?.trackingRevision)) {
      delete expected.proof;
      delete expected.finalRead;
    }
  }
}

function queuePartialReadingPage(job,page,continuation=false) {
  const part=batchFor(job,page.batchId);
  if (!part?.expected||part.receipt?.state==='complete'||!page.outcomes?.length) return;
  if (continuation) recordRowStates(part,page);
  const add=task=>{
    if (!job.partialReads?.some(item=>item.id===task.id)) (job.partialReads??=[]).push(task);
  };
  for (const outcome of page.outcomes) {
    if ((!terminalReadingStates.has(outcome.state)&&outcome.state!=='deferred')||
        outcome.saved?.sourceKey!==outcome.sourceKey||!Object.hasOwn(part.expected,outcome.sourceKey)) continue;
    const id=partialKey(page.batchId,outcome.sourceKey);
    const proof=part.expected[outcome.sourceKey].proof;
    if (proof && proof.state===outcome.state) continue;
    if (job.partialVerified) delete job.partialVerified[id];
    add({id,batchId:page.batchId,outcome});
  }
  // Later pages can also contain deferred rows with durable owner bindings.
  const signature=[page.total,page.counts?.queued,page.counts?.deferred,page.counts?.review].join('|');
  if (page.nextOffset!==undefined&&(continuation||job.partialPageTotals?.[page.batchId]!==signature)) {
    (job.partialPageTotals??={})[page.batchId]=signature;
    add({id:partialKey(page.batchId,'page-'+page.nextOffset),batchId:page.batchId,offset:page.nextOffset});
  }
}

async function backgroundReadingProof(account,job,task,dispatch) {
  const token=crypto.randomUUID();
  const part=batchFor(job,task.batchId);
  const {origin,token:accessToken}=account;
  const connection={origin,token:accessToken,userId:account.userId};
  const tasks=task.outcome&&job.readbackLimit?job.partialReads.filter(other=>other.batchId===task.batchId&&
    other.outcome&&partialDueAt(job,other)<=Date.now()).slice(0,job.readbackLimit):[task];
  job.activeReadback={token,until:Date.now()+35000};
  await put('settings',job);
  dispatch(async()=>{
    try {
      if (task.outcome) {
        const bulk=job.readbackLimit?await readInventoryBatch(connection,tasks.map(({outcome:{trackingId,sourceKey}})=>
          ({trackingId,sourceKey}))):null;
        const bindings=[];
        for (const item of tasks) {
          const expected=part?.expected?.[item.outcome.sourceKey];
          if (!expected) throw new Error('Missing local reading evidence.');
          try {
            bindings.push({item,binding:await verifyReadingBinding(connection,item.outcome,expected,bulk)});
          } catch (error) {
            if (error.status) throw error;
            bindings.push({item,error});
          }
        }
        return {bindings};
      }
      const page=await readingBatchRequest(connection,'/'+task.batchId+'?offset='+task.offset);
      if (page.batchId!==task.batchId||page.total!==part?.receipt.total||
          page.nextOffset!==undefined&&page.nextOffset<=task.offset) throw new Error('Invalid partial reading page.');
      return {page};
    } catch (error) { return {error}; }
  },async result=>{
    const current=await get('settings',job.id);
    if (current?.activeReadback?.token!==token) return;
    delete current.activeReadback;
    await transaction(['settings','entries'],'readwrite',async stores=>{
      const table=stores('settings'), entries=stores('entries');
      for (const {item,binding,error} of result.bindings??tasks.map(item=>({item,error:result.error}))) {
        const pending=current.partialReads?.find(entry=>entry.id===item.id);
        if (!pending) continue;
        if (error) {
          pending.retryAt=new Date(Date.now()+retryDelay(error,pending.failures??0)).toISOString();
          pending.failures=(pending.failures??0)+1;
          continue;
        }
        current.partialReads=current.partialReads.filter(entry=>entry.id!==item.id);
        if (result.page) queuePartialReadingPage(current,result.page,true);
        if (binding) {
          await rememberVerifiedBinding(table,entries,current,account,item.batchId,item.outcome.sourceKey,binding);
          (current.partialVerified??={})[item.id]=true;
        }
      }
      await table.put(current);
    });
    return publicJob(current);
  });
  return publicJob(job);
}

async function rememberVerifiedBinding(table,entries,job,account,batchId,sourceKey,binding) {
  job.firstVerifiedAt??=Date.now();
  job.lastVerifiedAt=Date.now();
  const expected=batchFor(job,batchId)?.expected?.[sourceKey];
  if (expected) expected.proof=binding;
  const id=job.id+'|source|'+sourceKey;
  const source=await table.get(id), previous=source?.binding;
  if (previous&&(previous.sourceRevision>binding.sourceRevision||previous.trackingId===binding.trackingId&&
      previous.revision>binding.revision)) return;
  await table.put({...source,id,binding:{...binding,sourceKey,batchId,archiveId:job.archiveId}});
  // Keep archived URLs and also recognize visits to the observed canonical
  // reader route when only one local entry owns this source.
  if (source?.root&&source.entryIds?.length===1) {
    const entry=await entries.get(source.entryIds[0]);
    const canonical=describeMangaKCapture(webUrl(source.root));
    if (entry?.account?.key===accountKey(account)&&canonical&&!entry.identities.includes(canonical.key)) {
      entry.identities.push(canonical.key);
      await entries.put(entry);
    }
  }
}

async function confirmSavedWorkJob(account,job) {
  const offset=job.readOffset??job.verifiedCount??0;
  const page=await readingBatchRequest(account,'/'+job.batchId+'?offset='+offset);
  if (page.batchId!==job.batchId||page.state!=='complete'||page.total!==job.receipt.total||
      Object.keys(job.expected??{}).length!==page.total) {
    throw new Error('The Website has not confirmed every saved reading capture.');
  }
  recordRowStates(job,page);
  const take=page.outcomes.slice(0,job.readbackLimit||6);
  if (!take.length || offset+take.length>page.total || new Set(take.map(item=>item.sourceKey)).size!==take.length) {
    throw new Error('The Website returned an incomplete reading receipt.');
  }
  const verified=[], pending=[];
  for (const [i,outcome] of take.entries()) {
    const expected=job.expected?.[outcome.sourceKey];
    if (!expected||expected.index!==undefined&&expected.index!==offset+i) throw new Error('The Website returned an unrecognized reading source.');
    expected.index=offset+i;
    if (!expected.finalRead) pending.push(outcome);
  }
  const bulk=job.readbackLimit&&pending.length?await readInventoryBatch(account,
    pending.map(({trackingId,sourceKey})=>({trackingId,sourceKey}))):null;
  for (const outcome of pending) {
    const expected=job.expected[outcome.sourceKey];
    try {
      const binding=await verifyReadingBinding(account,outcome,expected,bulk);
      verified.push({sourceKey:outcome.sourceKey,binding});
    } catch (error) {
      if (error.status&&error.status!==404) throw error;
      // A deleted or unmatched binding holds only that source. Keep the
      // confirmed siblings, drain later pages, and retry just the missing IDs.
      delete expected.proof;
      job.missingOffset=Math.min(job.missingOffset??Infinity,expected.index);
    }
  }
  for (const row of verified) job.expected[row.sourceKey].finalRead=true;
  job.readOffset=offset+take.length;
  job.verifiedCount=job.readOffset-Object.values(job.expected).filter(item=>
    item.index!==undefined&&item.index<job.readOffset&&!item.finalRead).length;
  delete job.retryAt;
  delete job.error;
  const drained=job.readOffset===page.total;
  const complete=drained&&job.verifiedCount===page.total;
  if (complete) delete job.failures;
  const next=complete&&job.remainingUploads?.[0];
  const completedBatch=job.batchId;
  for (const {sourceKey} of take) if (job.partialVerified) delete job.partialVerified[partialKey(completedBatch,sourceKey)];
  if (complete&&job.partialPageTotals) delete job.partialPageTotals[completedBatch];
  job.saved=complete&&!next&&!job.scan&&!job.deferredParts?.length;
  if (complete&&!job.saved) {
    (job.completedParts??=[]).push({receipt:job.receipt,expected:job.expected});
    if (next) job.remainingUploads.shift();
    startReadingPart(job,next||undefined);
  } else if (drained&&!complete) {
    job.readOffset=job.missingOffset??0;
    delete job.missingOffset;
    recordRetry(job,new Error('Some sources are still missing owner evidence. Leave those tabs open.'));
    if (job.incremental&&!job.paused&&(job.scan||job.remainingUploads?.length||job.deferredParts?.length)) {
      const {key,batchId,receipt,expected,readOffset,verifiedCount,retryAt,failures,error}=job;
      (job.deferredParts??=[]).push({key,batchId,receipt,expected,readOffset,verifiedCount,retryAt,failures,error});
      startReadingPart(job,job.remainingUploads?.shift());
    }
  }
  await transaction(['settings','entries'],'readwrite',async stores=>{
    const table=stores('settings');
    const entries=stores('entries');
    for (const {sourceKey,binding} of verified) {
      await rememberVerifiedBinding(table,entries,job,account,completedBatch,sourceKey,binding);
    }
    await table.put(job);
  });
  if (job.saved||job.incremental&&complete&&job.completedParts?.length===1) {
    await pullAccount(account).catch(()=>false);
  }
  return publicJob(job);
}

export async function confirmReadingJob(account,pendingJob) {
  const job=pendingJob??await get('settings',jobKey(account));
  if (job?.receipt?.state!=='complete'||job.saved||job.paused||Date.parse(job.retryAt)>Date.now()) return publicJob(job);
  try {
    if (job.revision===1) return await confirmSavedWorkJob(account,job);
    if (!await pullAccount(account)) throw new Error('The Website library is still loading.');
    const outcomes=[];
    for (let offset=0;offset!==undefined;) {
      const page=await readingBatchRequest(account,'/'+job.batchId+'?offset='+offset);
      if (page.state!=='complete'||page.total!==job.receipt.total||page.batchId!==job.batchId) {
        throw new Error('OmniList has not confirmed every saved reading capture.');
      }
      outcomes.push(...page.outcomes);
      offset=page.nextOffset;
    }
    if (outcomes.length!==job.receipt.total||outcomes.some(item=>!item.trackingId)) {
      throw new Error('OmniList returned an incomplete reading receipt.');
    }
    const savedRows=new Map((await all('remote')).filter(row=>row.key===accountKey(account)&&row.change.type==='tracking'&&!row.change.deleted)
      .map(row=>[row.change.id,row.change]));
    if (outcomes.some(item=>savedRows.get(item.trackingId)?.value?.media?.id!==item.mediaId)) {
      throw new Error('OmniList has not returned every reading entry in the account library.');
    }
    const items=new Map(outcomes.filter(item=>item.state==='tentative').map(item=>[item.sourceKey,item]));
    const pending=(job.ratings??[]).filter(item=>{
      const target=items.get(item.sourceKey);
      const tracking=savedRows.get(target?.trackingId);
      return target&&tracking?.value.media.provisional&&tracking.value.rating==null;
    });
    for (const {sourceKey,rating} of pending.slice(0,6)) {
      const target=items.get(sourceKey), tracking=savedRows.get(target.trackingId);
      await setTentativeReadingRating(account,tracking,rating,job.key+'-rating-'+sourceKey);
    }
    if (pending.length) {
      job.retryAt=undefined;
      delete job.error;
    } else {
      delete job.ratings;
      delete job.error;
      delete job.retryAt;
      await transaction(['settings'],'readwrite',async stores=>{
        const table=stores('settings');
        for (const {sourceKey,mediaId,trackingId,state} of outcomes) {
          const id=job.id+'|source|'+sourceKey;
          const source=await table.get(id);
          if (!source) continue;
          const {revision,value}=savedRows.get(trackingId);
          await table.put({...source,binding:{batchId:job.batchId,mediaId,trackingId,revision,state,
            status:value.status,resumeChapter:value.resumeChapter,completedChapter:value.completedChapter}});
        }
        await table.put({...job,saved:true});
      });
      job.saved=true;
      return publicJob(job);
    }
  } catch (error) {
    recordRetry(job,error);
  }
  await put('settings',job);
  return publicJob(job);
}

function recordRetry(job,error) {
  job.retryAt=new Date(Date.now()+retryDelay(error,job.failures??0)).toISOString();
  job.failures=(job.failures??0)+1;
  job.error=error.message;
  if ([400,401,403,404,409,413,422].includes(error.status)||job.failures>=6) {
    job.paused=true;
    job.error+=' The capture is local. Review Website access or changes before resuming.';
  }
}

const batchFor=(job,id)=>job?.batchId===id?job:[...(job?.completedParts??[]),...(job?.deferredParts??[])]
  .find(part=>part.receipt.batchId===id);

export async function readingReviewPage(account,offset=0,batchId) {
  const job=await get('settings',jobKey(account));
  const id=batchId??job?.batchId;
  if (!id || !batchFor(job,id) || !Number.isInteger(offset) || offset<0 || offset>=1000) return {outcomes:[]};
  return readingBatchRequest(account,'/'+id+'?offset='+offset);
}

async function reviewInput(account,batchId,sourceKey) {
  const job=await get('settings',jobKey(account));
  if (!batchFor(job,batchId)||!/^[a-f\d]{64}$/iu.test(sourceKey)) throw new Error('This reading review is no longer active.');
  const {capture,connectorChoices,outcome}=await readingBatchRequest(account,'/'+batchId+'/sources/'+sourceKey);
  if (capture?.sourceKey!==sourceKey) throw new Error('This reading entry changed. Refresh to review it again.');
  return {original:reviewEvidence(capture,connectorChoices),outcome};
}

export async function readingReviewSource(account,batchId,sourceKey) {
  return (await reviewInput(account,batchId,sourceKey)).original;
}

export async function approveReadingGroup(account,requests) {
  if (!Array.isArray(requests)||!requests.length||requests.length>25||
      new Set(requests.map(row=>row.sourceKey)).size!==requests.length) {
    throw new Error('Select up to 25 different sources for approval.');
  }
  let approved=0,interrupted=false;
  for (const {batchId,sourceKey,choiceId,revisions} of requests) {
    try {
      const {original,outcome}=await reviewInput(account,batchId,sourceKey);
      if (!choiceId||outcome?.state!=='review'||outcome.saved?.sourceKey!==sourceKey) continue;
      const fresh=readingChoiceRevisions(outcome);
      if (Object.keys(fresh).some(key=>fresh[key]!==revisions?.[key])) continue;
      const personal=await personalEvidence(accountKey(account),sourceKey);
      const verified=compareEditions(outcome,original,personal);
      if (verified.suggestion!==choiceId) continue;
      const job=await reviewReadingJob(account,batchId,sourceKey,choiceId,fresh);
      if (job?.selectionVerified) approved++;
    } catch (error) {
      if ([404,409,422].includes(error.status)) continue;
      interrupted=true;
      break;
    }
  }
  return {approved,held:requests.length-approved,interrupted,job:await readReadingJob(account)};
}

export async function readingMigrationChoices(account,entryId) {
  const entry=await get('entries',entryId);
  if (!entry||!visibleToAccount(entry,accountKey(account))) return [];
  const prefix=jobKey(account)+'|source|';
  const [sources,pending]=await transaction(['settings'],'readonly',stores=>Promise.all([
    stores('settings').prefixed(prefix),stores('settings').prefixed('saved-reading-progress|'+accountKey(account)+'|'),
  ]));
  const conflicts=new Set(pending.filter(job=>job.state==='conflict').map(job=>job.sourceKey));
  return sources.filter(row=>row.entryIds?.includes(entryId)).flatMap(row=>{
    const {sourceKey,series,pattern,sourceRevision}=row.binding??{};
    const conflict=conflicts.has(sourceKey);
    return (row.observations??[]).flatMap((observation,index)=>{
      const url=webUrl(observation.url);
      if (url?.protocol!=='https:'||aniListUrl(url)) return [];
      const structured=row.root?mangaKLocator(url)?.root===row.root:
        exactResumeDestination({...observation,source:{origin:url.origin,series,pattern}});
      return [{...observation,...(conflict&&index===0&&{conflict:sourceKey}),
        canChoose:Boolean(!conflict&&structured&&Number.isSafeInteger(sourceRevision))}];
    });
  });
}

export async function reviewReadingJob(account,batchId,sourceKey,choiceId,revisions) {
  const job=await get('settings',jobKey(account));
  const part=batchFor(job,batchId);
  if (!part||!/^[a-f\d]{64}$/iu.test(sourceKey)) throw new Error('This reading review is no longer active.');
  const outcome=await readingBatchRequest(account,'/'+batchId+'/review',{method:'POST',payload:{sourceKey,choiceId,...revisions}});
  let selectionVerified=false;
  if (job.partialReads) job.partialReads=job.partialReads.filter(task=>task.id!==partialKey(batchId,sourceKey));
  if (job.revision===1) {
    // Read the actual selected binding before replacing the earlier placeholder.
    try {
      const binding=await verifyReadingBinding(account,{...outcome,sourceKey},part.expected?.[sourceKey]);
      if (part.expected?.[sourceKey]) {
        part.expected[sourceKey].proof=binding;
        part.expected[sourceKey].result={state:outcome.state,resolution:outcome.resolution};
      }
      const id=job.id+'|source|'+sourceKey;
      await put('settings',{...await get('settings',id),id,binding:{...binding,sourceKey,batchId}});
      selectionVerified=await rememberReadingChoice(accountKey(account),sourceKey,binding,outcome.saved);
    } catch (error) {
      if (part!==job) throw new Error('The edition was submitted, but the Website could not confirm its saved binding. '+error.message);
      job.saved=false;
      job.verifiedCount=0;
    }
  }
  const receipt=await readingBatchRequest(account,'/'+batchId);
  part.receipt={...receipt,outcomes:undefined};
  await put('settings',job);
  return {...publicJob(job),selectionVerified};
}
