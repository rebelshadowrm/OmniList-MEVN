import {readReadingInventory,readReadingObservations,readSavedWorkCapabilities,retryDelay,saveReadingProgress} from './account.js';
import {accountKey} from './account-scope.js';
import {aniListUrl,digest,webUrl} from './archive.js';
import {all,get,put,transaction} from './db.js';
import {mangaK,mangaKPage} from './mangak-migration.js';
import {safeChapter} from './private-chapters.js';

const sourcePrefix=owner=>'reading-batch|'+owner+'|source|';
const pendingPrefix=owner=>'saved-reading-progress|'+owner+'|';
const positionMatches=(a,b)=>a?.resumeUrl===b?.resumeUrl&&(a?.resumeChapter??null)===(b?.resumeChapter??null);

async function queueObservation(owner,source,observation,explicitChoice=false) {
  const binding=source.binding;
  if (!binding?.sourceKey || !Number.isSafeInteger(binding.sourceRevision) ||
      !Number.isSafeInteger(binding.revision) || Date.parse(observation.observedAt)<=Date.parse(binding.observedAt)) return false;
  const id=pendingPrefix(owner)+binding.sourceKey;
  return transaction(['settings'],'readwrite',async stores=>{
    const table=stores('settings');
    const pending=await table.get(id);
    const latest=pending?.next??pending?.observation??binding;
    const choosingCurrent=explicitChoice&&source.resumeChoiceNeeded&&!pending;
    if (positionMatches(latest,observation)&&!choosingCurrent || Date.parse(observation.observedAt)<=Date.parse(latest.observedAt)) return false;
    if (pending?.state==='conflict') return false;
    if (pending?.submitted) {
      await table.put({...pending,next:observation,nextChoice:explicitChoice});
    } else {
      await table.put({id,sourceId:source.id,sourceKey:binding.sourceKey,trackingId:binding.trackingId,
        mediaId:binding.mediaId,key:crypto.randomUUID(),observation,explicitChoice,baseTrackingRevision:binding.revision,
        baseSourceRevision:binding.sourceRevision});
    }
    return true;
  });
}

export async function queueSavedReadingVisit(owner,{url,chapter,observedAt}) {
  if (!owner || !safeChapter(chapter) || !Number.isFinite(Date.parse(observedAt))) return false;
  const location=webUrl(url);
  if (location?.origin!==mangaK) return false;
  const locator=mangaKPage(location);
  if (!locator?.chapter) return false;
  // Keep the same case-sensitive identity and chapter token as tab ingestion.
  if (locator.pattern) {
    if (chapter!==locator.chapter && chapter!==locator.display) return false;
    chapter=locator.chapter;
  }
  const series=locator.pattern?locator.series:locator.series.toLowerCase();
  const sourceKey=await digest([mangaK,'reading:mangak.io:'+series]);
  const source=await get('settings',sourcePrefix(owner)+sourceKey);
  if (!source?.binding || source.root!==locator.root) return false;
  for (const id of source.entryIds??[]) {
    const entry=await get('entries',id);
    if (Date.parse(entry?.progress?.correctedAt)>=Date.parse(observedAt)) return true;
  }
  await queueObservation(owner,source,{resumeUrl:url,resumeChapter:chapter,observedAt:new Date(observedAt).toISOString()});
  return true;
}

export async function queueSavedReadingChoice(owner,entryId,url) {
  if (aniListUrl(url)) throw Error('Choose a saved reader chapter.');
  const matches=(await all('settings')).filter(item=>item.id.startsWith(sourcePrefix(owner))&&
    item.entryIds?.includes(entryId)&&item.observations?.some(value=>value.url===url));
  if (matches.length!==1) throw new Error('This saved chapter is no longer an unambiguous source for the account.');
  const [source]=matches;
  const choice=source.observations.find(value=>value.url===url);
  if (choice.chapter!=null&&!safeChapter(choice.chapter)) throw new Error('The saved chapter label is invalid.');
  return queueObservation(owner,source,{resumeUrl:url,resumeChapter:choice.chapter??null,observedAt:new Date().toISOString()},true);
}

const validRevision=(actual,base)=>Number.isSafeInteger(actual)&&Number.isSafeInteger(base)&&actual>=base&&base>=0;

async function readCurrent(connection,job) {
  const {binding,rows}=await readReadingInventory(connection,job.trackingId,1);
  const sources=rows?.filter(item=>item.sourceKey===job.sourceKey)??[];
  const selected=rows?.filter(item=>item.selected===true)??[];
  const [source]=sources;
  if (sources.length!==1||selected.length>1||!binding?.tracking||binding.trackingId!==job.trackingId||
      binding.mediaId!==job.mediaId||!validRevision(binding.trackingRevision,job.accepted?.revision??job.baseTrackingRevision)||
      !validRevision(source.sourceRevision,job.accepted?.sourceRevision??job.baseSourceRevision)) {
    throw new Error('The saved reading entry or source changed.');
  }
  return {binding,source,selected:selected[0]};
}

async function verifyProgress(connection,job) {
  const current=await readCurrent(connection,job);
  const seen=new Set();
  let after;
  let verified=false;
  do {
    const page=await readReadingObservations(connection,job.trackingId,job.sourceKey,after);
    if (page.trackingId!==job.trackingId||page.sourceKey!==job.sourceKey||!Array.isArray(page.observations)||
        page.next!=null&&(!/^[a-f0-9]{24}$/u.test(page.next)||seen.has(page.next))) break;
    verified=page.observations.some(event=>event.eventKey===job.accepted.eventKey&&
      positionMatches(event,job.observation)&&event.observedAt===job.observation.observedAt);
    after=page.next;
    seen.add(after);
  } while (after&&!verified);
  if (!verified) throw new Error('The Website has not returned the saved chapter observation.');
  return current;
}

const bindingFrom=(local,binding,source)=>({...local.binding,revision:binding.trackingRevision,
  sourceRevision:source.sourceRevision,status:binding.tracking.status,rating:binding.tracking.rating,
  completedChapter:binding.tracking.completedChapter,resumeChapter:binding.tracking.resumeChapter,
  resumeUrl:source.resumeUrl,observedAt:source.progress?.observedAt});

// The entire attempted observation stays local on a stale revision. A
// deliberate review can keep the Website pointer without deleting that link.
export async function reviewSavedReadingConflict(connection,entryId,sourceKey,review,choice='remote') {
  const owner=accountKey(connection),id=pendingPrefix(owner)+sourceKey;
  const job=await get('settings',id);
  const local=job&&await get('settings',job.sourceId);
  if (job?.state!=='conflict'||aniListUrl((job.next??job.observation)?.resumeUrl)||job.sourceId!==sourcePrefix(owner)+sourceKey||
      !local?.entryIds?.includes(entryId)||local.binding?.trackingId!==job.trackingId||
      local.binding.mediaId!==job.mediaId) throw Error('Refresh this reading entry first.');
  let {binding,source,selected}=await readCurrent(connection,job);
  const revision=binding.trackingRevision,sourceRevision=source.sourceRevision;
  const current={key:job.key,sourceKey,revision,sourceRevision};
  if (!review) return {review:current,local:job.next??job.observation,
    account:{resumeUrl:(selected??source).resumeUrl,resumeChapter:binding.tracking.resumeChapter}};
  if (Object.keys(current).some(key=>current[key]!==review[key])) throw Error('The position changed. Review it again.');
  if (choice==='local') {
    const observation={...(job.next??job.observation),observedAt:new Date().toISOString()};
    const result=await saveReadingProgress(connection,job.trackingId,sourceKey,
      {baseTrackingRevision:revision,baseSourceRevision:sourceRevision,observation},crypto.randomUUID());
    const accepted={sourceRevision:result?.sourceRevision,revision:result?.binding?.trackingRevision,eventKey:result?.eventKey};
    if (!result?.projected||result.sourceKey!==sourceKey||result.binding?.trackingId!==job.trackingId||
        result.binding?.mediaId!==job.mediaId||!accepted.eventKey||!validRevision(accepted.revision,revision)||
        !validRevision(accepted.sourceRevision,sourceRevision)) throw Error('The Website did not confirm your chosen chapter.');
    ({binding,source,selected}=await verifyProgress(connection,{...job,accepted,observation}));
    if (selected?.sourceKey!==sourceKey||source.resumeUrl!==observation.resumeUrl||
        (binding.tracking.resumeChapter??null)!==(observation.resumeChapter??null)) {
      throw Error('The saved chapter changed. Review both positions again.');
    }
  } else if (choice!=='remote') throw Error('Choose a reading position.');
  await transaction(['settings'],'readwrite',async stores=>{
    const table=stores('settings'),pending=await table.get(id),latest=await table.get(job.sourceId);
    if (pending?.key!==job.key||pending.state!=='conflict'||latest?.binding?.trackingId!==job.trackingId||
        latest.binding.mediaId!==job.mediaId||latest.binding.revision>revision||latest.binding.sourceRevision>sourceRevision) {
      throw Error('The reading conflict changed. Refresh this title.');
    }
    const retained=[...latest.observations??[]];
    for (const event of [job.observation,job.next].filter(Boolean)) {
      if (!retained.some(item=>item.url===event.resumeUrl&&item.chapter===event.resumeChapter)) {
        retained.push({url:event.resumeUrl,chapter:event.resumeChapter,observedAt:event.observedAt});
      }
    }
    await table.put({...latest,observations:retained,resumeChoiceNeeded:false,binding:bindingFrom(latest,binding,source)});
    await table.delete(id);
  });
  return {retained:true};
}

export async function syncSavedReadingProgress(connection,sourceKey) {
  const owner=accountKey(connection);
  const pending=sourceKey?[await get('settings',pendingPrefix(owner)+sourceKey)].filter(Boolean):
    (await all('settings')).filter(item=>item.id.startsWith(pendingPrefix(owner)));
  if (!pending.length) return [];
  const outcomes=[];
  let capabilities;
  for (const job of pending) {
    if (aniListUrl(job.observation?.resumeUrl)||aniListUrl(job.next?.resumeUrl)) continue;
    if (job.state==='conflict') { outcomes.push('Reading progress needs review in the title details'); continue; }
    if (job.retryAt>Date.now()) continue;
    try {
      capabilities??=readSavedWorkCapabilities(connection);
      if ((await capabilities)?.readingProgress?.revision!==1) return ['Reading progress awaits Website support'];
      if (!job.submitted) await put('settings',{...job,submitted:true});
      const {baseTrackingRevision,baseSourceRevision,observation}=job;
      if (!job.accepted) {
        const response=await saveReadingProgress(connection,job.trackingId,job.sourceKey,
          {baseTrackingRevision,baseSourceRevision,observation},job.key);
        if (response?.sourceKey!==job.sourceKey||response.binding?.trackingId!==job.trackingId||
            response.binding.mediaId!==job.mediaId||typeof response.eventKey!=='string'||!response.eventKey||
            !validRevision(response.binding.trackingRevision,baseTrackingRevision)||
            !validRevision(response.sourceRevision,baseSourceRevision)||typeof response.projected!=='boolean') {
          throw Error('The Website did not confirm the saved chapter.');
        }
        job.accepted={sourceRevision:response.sourceRevision,revision:response.binding.trackingRevision,
          eventKey:response.eventKey,projected:response.projected};
        await put('settings',{...job,submitted:true});
      }
      const {binding,source,selected}=await verifyProgress(connection,job);
      const current=job.accepted.projected&&(!selected||selected.sourceKey===job.sourceKey)&&
        source.resumeUrl===observation.resumeUrl&&source.progress?.observedAt===observation.observedAt&&
        binding.tracking.resumeChapter===observation.resumeChapter;
      await transaction(['settings'],'readwrite',async stores=>{
        const table=stores('settings');
        const local=await table.get(job.sourceId);
        if (!local||local.binding?.trackingId!==job.trackingId||local.binding.mediaId!==job.mediaId||
            local.binding.revision>binding.trackingRevision||local.binding.sourceRevision>source.sourceRevision) {
          throw new Error('The local reading entry changed.');
        }
        await table.put({...local,...(current&&job.explicitChoice&&{resumeChoiceNeeded:false}),binding:bindingFrom(local,binding,source)});
        if (!job.next) await table.delete(job.id);
        else await table.put({...job,key:crypto.randomUUID(),submitted:false,next:undefined,nextChoice:undefined,retryAt:undefined,
          accepted:undefined,failures:0,state:current?undefined:'conflict',observation:job.next,explicitChoice:job.nextChoice,
          baseTrackingRevision:binding.trackingRevision,baseSourceRevision:source.sourceRevision});
      });
      outcomes.push(current?'Saved chapter verified':'Observation saved; newer account position preserved');
    } catch (error) {
      const denied=[400,401,403,404,409,422].includes(error.status);
      const failures=(job.failures??0)+1;
      await put('settings',{...job,submitted:true,failures,state:denied?'conflict':undefined,
        retryAt:Date.now()+retryDelay(error,failures-1)});
      outcomes.push(denied?'Reading progress needs review':'Reading progress awaits retry');
    }
  }
  return outcomes;
}
