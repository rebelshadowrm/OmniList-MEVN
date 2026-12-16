import {all,get,put,transaction} from './db.js';
import {accountKey,privateRulesForAccount,visibleToAccount} from './account-scope.js';
import {pullAccount,readingBatchRequest,setTentativeReadingRating} from './account.js';
import {describe} from './adapters.js';
import {digest,webUrl} from './archive.js';
import {loadPrivateAliasCache,privateAliasCache,privateAliasSources,readPrivateAliasPage,rememberPrivateAliasMetadata} from './private-aliases.js';
import {hasReaderGrant} from './reader-access.js';
import {exactResumeDestination} from './exact-resume.js';
import {safeChapter} from './private-chapters.js';
import {readingLookupTerms,readingLookupKey} from './reading-lookup.js';
import {captureMangaKRoot,mangaBuddy,mangaK,mangaKLocator,mangaKResume} from './mangak-migration.js';
import {adaptReaderInterval,defaultReaderPacing,readReaderPacing,readerBackoffDue,readerNetworkRetryMs,readerPacingDue} from './reader-pacing.js';

const jobKey = account => 'reading-batch|'+accountKey(account);
const urlFor = value => {
  const url=webUrl(value);
  return url?.protocol==='https:' && !url.port && !url.username && !url.password &&
    /^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/iu.test(url.hostname) && !/\.(local|localhost)$/iu.test(url.hostname) &&
    value.length<=2048 && !/[\s\\]/u.test(value) ? url : null;
};
const kind = value => ['MANGA','MANHWA','MANHUA','WEBCOMIC'].includes(value) ? value : undefined;
const publicText = value => readingLookupTerms(value)[0] &&
  !/(?:[a-z0-9-]+\.)+[a-z]{2,24}[#?]|\b(?:https?|ftp|file):/iu.test(value) ? value.trim() : null;

function publicMetadata(entry, evidence) {
  const name=publicText(evidence?.metadata.title??entry.title);
  if (!name) return null;
  const aliases=evidence?.aliases??entry.aliases??[];
  const qualified=aliases.find(alias=>readingLookupKey(alias)===readingLookupKey(name)+' the comic');
  const unique=new Map();
  for (const value of qualified?[qualified,...aliases]:aliases) {
    const title=publicText(value), key=readingLookupKey(title);
    if (title && key!==readingLookupKey(name) && !unique.has(key)) unique.set(key,title);
  }
  const credits=evidence?.creators??[
    ...[...new Set(evidence?.metadata.authors)].map(name=>({name,role:'author'})),
    ...[...new Set(evidence?.metadata.artists)].map(name=>({name,role:'artist'})),
  ];
  const creators=credits.filter(({name})=>name?.length<=120&&publicText(name))
    .slice(0,8).map(({name,role})=>({name,...(role?.length<=64&&publicText(role)&&{role})}));
  const synopsis=evidence?.metadata.summary?.replace(/<[^>]*>/gu,' ').replace(/[\p{Cc}\p{Cf}\s]+/gu,' ')
    .replace(/(?:https?|ftp|file):\/\/\S+/giu,'').trim().slice(0,2000).trim();
  return {title:name,aliases:[...unique.values()].slice(0,4),creators,
    ...(synopsis&&{synopsis}),medium:kind(evidence?.metadata.kind)};
}

const planId=job=>job.id+'|plan';
const resultId=(job,index)=>job.id+'|root|'+index;
const migrationResultId=(job,root)=>job.id+'|migration-root|'+root;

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

function enforceBatchLimit(payload) {
  if (payload.captures.length>1000 || new TextEncoder().encode(JSON.stringify(payload)).length>4*1024*1024) {
    throw new Error('This reading library exceeds the Website batch limit of 1,000 captures or 4 MiB. Your library remains local.');
  }
}

async function prepare(account,allowProviders,migrateMangaK) {
  const owner=accountKey(account), settings=await get('settings','preferences');
  const rules=privateRulesForAccount(settings,owner), captures=new Map();
  const roots=[], rootIndices=new Map();
  let omitted=0;
  for (const entry of await all('entries')) {
    if (entry.kind!=='reading'||!visibleToAccount(entry,owner)||entry.account?.deleted) continue;
    const progress=entry.progress??{}, refs=new Map((entry.references??[]).map(ref=>[ref.url,ref]));
    const selected=new Set();
    const sources=privateAliasSources(entry,settings,owner,{includeLinked:true}).filter(source=>source.kind==='mangak'&&!source.mapped);
    for (const value of new Set([progress.resumeUrl,entry.resumeCandidate?.url,...refs.keys()])) {
      const url=urlFor(value);
      if (!url || !refs.has(value)) continue;
      if (url.origin===mangaBuddy && !migrateMangaK) continue;
      const parsed=describe(value,null,rules,{allowAliases:false});
      if (parsed?.kind!=='reading'||!entry.identities?.includes(parsed.key)) continue;
      const identity=url.origin+'|'+parsed.key;
      if (selected.has(identity)) continue;
      const series=parsed.sourceSeriesId??parsed.key.split(':').at(-1);
      const locator=migrateMangaK && mangaKLocator(url);
      if (migrateMangaK && [mangaK,mangaBuddy].includes(url.origin) && !locator) continue;
      const sourcePage=locator ? {kind:'mangak',origin:mangaK,url:locator.root,slug:new URL(locator.root).pathname.slice(1)} :
        sources.find(source=>source.origin===url.origin && source.slug===series);
      const stored=entry.readingMetadata;
      const otherEvidence=url.origin!=='https://mangak.io' && stored?.origin===url.origin&&stored.series===series ?
        {metadata:stored,creators:stored.creators,aliases:stored.aliases} : null;
      const metadata=locator ? null : publicMetadata(entry,otherEvidence);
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
      const sourceKey=await digest([url.origin,parsed.key]);
      if (!captures.has(sourceKey)) captures.set(sourceKey,{rootIndex,entryTitle:entry.title,
        ...(locator&&{locator,pattern}),
        rating:Number.isFinite(entry.rating)&&entry.rating>=0&&entry.rating<=10?entry.rating:undefined,
        row:{sourceKey,...metadata,source,progress:{resumeChapter,completedChapter,observedAt:observed}}});
    }
    if (!selected.size) omitted++;
  }
  const rows=[...captures.values()];
  enforceBatchLimit({allowProviders,captures:rows.map(item=>item.row)});
  return {rows,roots,omitted};
}

const publicJob = job => job&&({batchId:job.batchId,omitted:job.omitted,receipt:job.receipt,allowProviders:job.allowProviders,
  migration:job.migration,finished:job.finished===true,
  evidence:job.evidence,retryAt:job.retryAt,error:job.error,saved:job.saved===true,
  scan:job.scan&&{completed:job.scan.cursor,total:job.scan.total,stopped:job.scan.stopped,phase:job.scan.phase,
    ...(job.pacing?.adaptive&&job.scan.phase==='conversion'&&{adaptive:true})}});

export async function readReadingJob(account) { return publicJob(await get('settings',jobKey(account))); }

export async function beginReadingJob(account,allowProviders,migrateMangaK=false) {
  const id=jobKey(account), existing=await get('settings',id);
  if (existing&&!existing.saved&&!existing.finished) return publicJob(existing);
  if (Math.max(Date.parse(existing?.retryAt)||0,Date.parse(existing?.readerRetryAt)||0)>Date.now()) return publicJob(existing);
  const plan=await prepare(account,allowProviders,migrateMangaK);
  if (!plan.rows.length) throw new Error('There are no eligible reading captures. Add tabs or import a session first.');
  const hash=await digest({plan,allowProviders:allowProviders===true});
  if (existing?.saved&&existing.hash===hash) return publicJob(existing);
  const converting=plan.rows.some(item=>item.locator);
  const cached=converting?[]:await cachedSeries(account,plan.roots);
  const pendingRoots=plan.roots.flatMap((_,i)=>cached[i]?.metadata?[]:[i]);
  const reused=plan.roots.length-pendingRoots.length;
  const pacing=await readReaderPacing(account.origin);
  if (pacing.adaptive&&!converting) throw new Error('Select MangaK conversion to use the configured adaptive pacing.');
  const job={id,key:crypto.randomUUID(),hash,omitted:plan.omitted,allowProviders:allowProviders===true,evidence:{},
    pacing,
    scan:{cursor:0,total:pendingRoots.length,attempts:0,retries:0,...(converting&&newMigrationScan())}};
  if (reused) job.evidence['cache-reused']=reused;
  await transaction(['settings'],'readwrite',async stores=>{
    const table=stores('settings');
    await table.put({...plan,pendingRoots,id:planId(job)});
    await Promise.all(cached.flatMap((result,i)=>result?.metadata?[table.put({id:resultId(job,i),result})]:[]));
    await table.put(job);
  });
  return publicJob(job);
}

function newMigrationScan() {
  return {phase:'conversion',combined:true,checked:{},chain:[],sourceRequestMs:0,pacingWaitMs:0};
}

async function resolveMangaKCaptures(plan,job) {
  const scan=job.scan;
  const rows=[], groups=new Map(), failures={};
  let converted=0, current=0, collisions=0, held=0;
  for (const item of plan.rows) {
    if (!item.locator) { rows.push(item); continue; }
    const result=scan.checked[item.locator.root];
    const value=result?.root && mangaKResume(item.row.source.resumeUrl,result.root);
    if (!value) {
      const state=result?.status??(scan.stopReason==='reader-request-budget'?'unchecked-after-budget':'unchecked-after-block');
      failures[state]=(failures[state]??0)+1;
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
    const [{item,value}]=group;
    const equivalent=group.every(other=>other.value===value && other.item.rating===item.rating &&
      JSON.stringify(other.item.row.progress)===JSON.stringify(item.row.progress));
    if (!equivalent) {
      held+=group.length;
      job.omitted+=group.length;
      continue;
    }
    if (scan.stopped&&!job.pacing?.adaptive?.maxRequests) {
      job.omitted+=group.length;
      continue;
    }
    const series=new URL(root).pathname.slice(1);
    const source={resumeUrl:value};
    if (exactResumeDestination({url:value,chapter:item.row.progress.resumeChapter,source:{origin:mangaK,series,pattern:item.pattern}})) {
      Object.assign(source,{series,chapterPattern:item.pattern});
    }
    const sourceKey=await digest([mangaK,'reading:mangak.io:'+series.toLowerCase()]);
    rows.push({...item,root,row:{...item.row,sourceKey,source}});
  }
  job.migration={converted,alreadyCurrent:current,canonicalCollisions:collisions,heldCollisions:held,failures,
    ...(scan.stopped&&{captureStopped:true,stopReason:scan.stopReason}),
    requests:scan.attempts,sourceRequestMs:scan.sourceRequestMs,pacingWaitMs:scan.pacingWaitMs,
    elapsedMs:Date.now()-scan.startedAt,...(scan.measurements&&{measurements:scan.measurements,
      backoffWaitMs:scan.backoffWaitMs,rateLimitWaitMs:scan.rateLimitWaitMs})};
  return rows;
}

async function finishReadingPayload(table,job,captures,ratings) {
  if (!captures.length) {
    if (!job.migration) throw new Error('No reading captures could be prepared.');
    await table.put({...job,finished:true,scan:undefined,retryAt:job.readerRetryAt});
  } else {
    const payload={allowProviders:job.allowProviders,captures};
    enforceBatchLimit(payload);
    await table.put({...job,payload,ratings,scan:undefined,retryAt:undefined});
  }
  await table.delete(planId(job));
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
  if (job.pacing?.adaptive?.maxRequests && scan.attempts>=job.pacing.adaptive.maxRequests && scan.cursor<scan.total) {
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
        const metadata=item.root ? evidence && publicMetadata({title:item.entryTitle},evidence) : {};
        if (!metadata) { job.omitted++; continue; }
        captures.push({...item.row,...metadata});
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
  const initial=plan.roots[scan.cursor].source.url;
  const next=scan.chain.at(-1)??initial;
  const cached=scan.checked[next];
  const adaptive=job.pacing?.adaptive;
  const sample=adaptive&&!cached ? {headersMs:0,bodyMs:0,parseMs:0,persistMs:0,lagMs:0} : undefined;
  if (sample) {
    // Reserve through the request deadline plus the interval. A worker that
    // disappears in flight cannot restart the same root at an earlier rate.
    const reserved=Date.now(), reservationStarted=performance.now();
    const interval=scan.intervalMs??adaptive.initialIntervalMs;
    job.retryAt=new Date(reserved+8000+interval).toISOString();
    await put('settings',job);
    if (Date.now()-reserved>=1000) return publicJob(job);
    sample.persistMs=performance.now()-reservationStarted;
  }
  const started=Date.now();
  const result=cached ?? await captureMangaKRoot(next,sample);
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
    if (result.status==='redirect') scan.chain.push(result.root);
    else {
      const finalized={status:result.status,...(result.status==='resolved'&&{root:result.root})};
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
    if (result.evidence) await table.put({id:migrationResultId(job,result.root),evidence:result.evidence});
    if (sample) {
      sample.persistMs+=performance.now()-persistStarted;
      const {intervalMs,pressured}=adaptReaderInterval(job.pacing,scan.intervalMs,sample);
      scan.intervalMs=intervalMs;
      const totals=scan.measurements??={samples:0,pressureEvents:0,throttleRetries:0,transientRetries:0,
        headersMs:0,bodyMs:0,parseMs:0,persistMs:0,maxLagMs:0};
      totals.samples++;
      totals.pressureEvents+=Number(pressured);
      totals.throttleRetries+=Number(Boolean(retryThrottle));
      totals.transientRetries+=Number(Boolean(retryTransient));
      for (const field of ['headersMs','bodyMs','parseMs','persistMs']) totals[field]+=sample[field];
      totals.maxLagMs=Math.max(totals.maxLagMs,sample.lagMs);
      totals.finalIntervalMs=intervalMs;
    }
    const completed=Date.now();
    const hasNext=!cached&&!shouldStop&&scan.cursor<scan.total;
    const cadence=hasNext ? readerPacingDue(job.pacing??defaultReaderPacing,scan.attempts,started,completed,scan.intervalMs) : 0;
    const backoff=hasNext ? Math.max(transient?completed+readerNetworkRetryMs:0,
      retryThrottle?readerBackoffDue(result.retryAfter,completed):0) : 0;
    const due=Math.max(cadence,backoff);
    job.retryAt=due?new Date(due).toISOString():undefined;
    const now=Date.now();
    scan.scheduledWaitMs=Math.max(0,due-now);
    if (adaptive) {
      scan.scheduledBackoffMs=Math.max(0,backoff-Math.max(cadence,now));
      scan.scheduledRateLimit=Boolean(retryThrottle);
    }
    await table.put(job);
  });
  return publicJob(job);
}

async function scanReadingJob(job,account) {
  const plan=await get('settings',planId(job));
  if (!plan) throw new Error('The local scan checkpoint is missing.');
  if (job.scan.phase==='conversion') return convertReadingJob(job,plan);
  const scan=job.scan, index=plan.pendingRoots?.[scan.cursor]??scan.cursor;
  if (scan.cursor===scan.total||scan.stopped) {
    const probes=await transaction(['settings'],'readwrite',async stores=>{
      const table=stores('settings');
      const results=await Promise.all(plan.roots.map((_,i)=>table.get(resultId(job,i))));
      const captures=[], ratings=[];
      for (const {row,rootIndex,entryTitle,rating} of plan.rows) {
        const found=results[rootIndex]?.result;
        const metadata=found?.metadata ? publicMetadata({title:entryTitle,aliases:row.aliases},found) : row.title ? {} : null;
        if (!metadata) {
          job.omitted++;
          continue;
        }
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

export async function advanceReadingJob(account) {
  const job=await get('settings',jobKey(account));
  if (!job || job.finished || job.receipt?.state==='complete' || Date.parse(job.retryAt)>Date.now()) return publicJob(job);
  if (job.scan) return scanReadingJob(job,account);
  try {
    const receipt=job.batchId ? await readingBatchRequest(account,'/'+job.batchId+'/process',{method:'POST'}) :
      await readingBatchRequest(account,'',{method:'POST',payload:job.payload,key:job.key});
    if (!/^[a-f\d]{24}$/iu.test(receipt?.batchId) || job.batchId && receipt.batchId!==job.batchId) {
      throw new Error('The Website did not return a reading batch receipt.');
    }
    job.batchId=receipt.batchId;
    job.receipt={...receipt,outcomes:undefined};
    job.retryAt=receipt.retryAt ?? (receipt.state==='processing'?new Date(Date.now()+1000).toISOString():undefined);
    delete job.payload;
    delete job.error;
  } catch (error) {
    job.error=error.message;
    job.retryAt=new Date(Date.now()+Math.max(1,retrySeconds(error.retryAfter),eventualDelay(error))*1000).toISOString();
  }
  await put('settings',job);
  return publicJob(job);
}

export async function confirmReadingJob(account) {
  const job=await get('settings',jobKey(account));
  if (job?.receipt?.state!=='complete'||job.saved||Date.parse(job.retryAt)>Date.now()) return publicJob(job);
  try {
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
      job.saved=true;
      delete job.ratings;
      delete job.error;
      delete job.retryAt;
    }
  } catch (error) {
    job.error=error.message;
    job.retryAt=new Date(Date.now()+5000).toISOString();
  }
  await put('settings',job);
  return publicJob(job);
}

function retrySeconds(value) { return Number(value)||Math.max(0,(Date.parse(value)-Date.now())/1000)||0; }

function eventualDelay(error) { return !error.status||error.status>=500||error.status===429?5:60; }

export async function readingReviewPage(account,offset=0) {
  const job=await get('settings',jobKey(account));
  if (!job?.batchId || !Number.isInteger(offset) || offset<0 || offset>=1000) return {outcomes:[]};
  return readingBatchRequest(account,'/'+job.batchId+'?offset='+offset);
}

export async function readingReviewSource(account,batchId,sourceKey) {
  const job=await get('settings',jobKey(account));
  if (job?.batchId!==batchId || !/^[a-f\d]{64}$/iu.test(sourceKey)) throw new Error('This reading review is no longer active.');
  const {capture}=await readingBatchRequest(account,'/'+batchId+'/sources/'+sourceKey);
  return {title:capture.title,chapter:capture.progress?.resumeChapter};
}

export async function reviewReadingJob(account,batchId,sourceKey,choiceId) {
  const job=await get('settings',jobKey(account));
  if (job?.batchId!==batchId || !/^[a-f\d]{64}$/iu.test(sourceKey)) throw new Error('This reading review is no longer active.');
  await readingBatchRequest(account,'/'+batchId+'/review',{method:'POST',payload:{sourceKey,choiceId}});
  const receipt=await readingBatchRequest(account,'/'+batchId);
  job.receipt={...receipt,outcomes:undefined};
  await put('settings',job);
  return publicJob(job);
}
