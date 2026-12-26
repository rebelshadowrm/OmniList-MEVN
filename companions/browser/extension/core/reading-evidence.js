import {readInventoryBatch,readReadingInventory,readReadingObservations,readSavedWorkCapabilities} from './account.js';
import {accountKey} from './account-scope.js';
import {transaction} from './db.js';
import {mangaKResume} from './mangak-migration.js';
import {readerPosition} from './reader-position.js';

const id=value=>typeof value==='string'&&/^[a-f0-9]{24}$/u.test(value);
const sourceId=value=>typeof value==='string'&&/^[a-f0-9]{64}$/u.test(value);
export const observedKey=event=>JSON.stringify([event.resumeUrl,event.resumeChapter??null,event.observedAt]);
const pendingResolutions=new Set(['not-searched','no-match','incomplete','retryable','authentication-required']);
const safeRevision=(actual,minimum)=>Number.isSafeInteger(minimum)&&minimum>=0&&Number.isSafeInteger(actual)&&actual>=minimum;

export function readbackLimit(capabilities) {
  const readback=capabilities?.readingReadback;
  return readback?.revision===1&&Number.isSafeInteger(readback.limit)&&readback.limit>0?Math.min(50,readback.limit):0;
}

// A batch response supplies the first page of events. Do not fetch that page twice,
// or rely on the capped list of recent positions in a source projection.
async function readEvents(account,{trackingId,sourceKey},firstPage,wanted) {
  const confirmed=new Set(), cursors=new Set();
  if (!wanted.size) return confirmed;
  let after;
  do {
    const page=firstPage??await readReadingObservations(account,trackingId,sourceKey,after);
    firstPage=undefined;
    if (page?.trackingId!==trackingId||page.sourceKey!==sourceKey||!Array.isArray(page.observations)||
        page.next!=null&&(!id(page.next)||cursors.has(page.next))) throw new Error('Invalid reading history page.');
    for (const event of page.observations) {
      const key=observedKey(event);
      if (wanted.has(key)) confirmed.add(key);
    }
    after=page.next;
    cursors.add(after);
  } while (after&&confirmed.size<wanted.size);
  return confirmed;
}

function matchingSource(view,saved) {
  const binding=view?.binding;
  if (view?.missing||!id(saved.trackingId)||!id(saved.mediaId)||!sourceId(saved.sourceKey)||
      binding?.trackingId!==saved.trackingId||binding.mediaId!==saved.mediaId||
      !safeRevision(binding.trackingRevision,saved.trackingRevision)||!binding.tracking||!Array.isArray(view.rows)) return;
  const sources=view.rows.filter(row=>row.sourceKey===saved.sourceKey);
  return sources.length===1?sources[0]:undefined;
}

export async function verifyReadingBinding(account,outcome,expected,bulk) {
  const saved=outcome.saved;
  if (!saved||saved.sourceKey!==outcome.sourceKey||saved.trackingId!==outcome.trackingId||
      saved.mediaId!==outcome.mediaId||!id(saved.trackingId)||!id(saved.mediaId)||!sourceId(saved.sourceKey)||
      !Number.isSafeInteger(saved.trackingRevision)) throw new Error('The Website did not return a saved reading binding.');
  const view=bulk?bulk.get(saved.sourceKey):await readReadingInventory(account,saved.trackingId,1);
  const source=matchingSource(view,saved);
  if (!source||!safeRevision(source.sourceRevision,0)) throw new Error('The Website has not returned the owner’s reading entry and source.');
  const events=expected?.source.observations??[];
  const wanted=new Set(events.map(observedKey));
  if ((await readEvents(account,saved,bulk&&view,wanted)).size!==wanted.size) {
    throw new Error('The Website has not returned every submitted reading observation.');
  }
  if (expected) {
    const matches=(url,chapter)=>url===expected.source.resumeUrl&&(chapter??null)===(expected.progress?.resumeChapter??null);
    if (!matches(source.resumeUrl,source.progress?.resumeChapter??source.resumeChapter)&&
        !source.observations?.some(item=>matches(item.url,item.displayChapter??(item.episodeId?null:item.chapter)))&&
        !events.some(event=>matches(event.resumeUrl,event.resumeChapter))) {
      throw new Error('The Website has not returned the submitted resume URL and chapter.');
    }
  }
  const {binding}=view, {tracking}=binding;
  return {mediaId:binding.mediaId,trackingId:binding.trackingId,revision:binding.trackingRevision,
    status:tracking.status,resumeChapter:tracking.resumeChapter,completedChapter:tracking.completedChapter,
    rating:tracking.rating,resumeUrl:source.resumeUrl,observedAt:source.progress?.observedAt,
    origin:source.origin,series:source.series,pattern:source.pattern,sourceRevision:source.sourceRevision,workState:binding.workState,
    state:outcome.state,resolution:outcome.resolution};
}

// A capture, a durable owner save, and a catalog decision have different lifetimes.
// Recheck the exact archived occurrence, not simply another URL on the same title.
export async function verifiedReadingCleanup(account,tabs,archiveId) {
  const owner=accountKey(account), results=new Map();
  const prefix='reading-batch|'+owner+'|source|';
  const [sources,edits]=await transaction(['settings'],'readonly',store=>Promise.all([
    store('settings').prefixed(prefix),store('settings').prefixed('saved-reading-progress|'+owner+'|'),
  ]));
  const pending=new Set(edits.map(row=>row.sourceKey));
  const byUrl=new Map();
  for (const source of sources) {
    for (const original of source.originals??[]) {
      const matches=byUrl.get(original.url)??[];
      matches.push({original,source});
      byUrl.set(original.url,matches);
    }
  }
  const request=new Map();
  const hold=(tab,reason)=>results.set(tab.id,{reason});
  for (const tab of tabs) {
    const matches=byUrl.get(tab.url);
    if (!matches?.length) continue;
    if (matches.length!==1) {hold(tab,'Multiple saved sources refer to this link. Review them first.');continue;}
    const [{original,source}]=matches, local=source.binding;
    if (!readerPosition(original.url,original.chapter,source.root?undefined:local)) {
      hold(tab,'A verified reader chapter is required.');continue;
    }
    if (archiveId&&(original.archiveId!==archiveId||local?.archiveId!==archiveId)||
        tab.capturedAt&&original.observedAt&&tab.capturedAt!==original.observedAt) {
      hold(tab,'This position was not verified for the selected capture. Sync this capture first.');continue;
    }
    if (!local||!id(local.trackingId)||!id(local.mediaId)||!sourceId(local.sourceKey)||source.id!==prefix+local.sourceKey) {
      hold(tab,'The Website save is not verified yet.');continue;
    }
    if (source.resumeChoiceNeeded||pending.has(local.sourceKey)) {
      hold(tab,'Choose a position or finish syncing the pending reading change.');continue;
    }
    if (source.root&&mangaKResume(original.url,source.root)!==original.url) {
      hold(tab,'The account has a rewritten link. Keep the original open until independently verified.');continue;
    }
    if (source.root&&(!original.observedAt||!Number.isFinite(Date.parse(original.observedAt)))) {
      hold(tab,'Missing the exact chapter observation.');continue;
    }
    if (local.state==='review'||local.resolution==='ambiguous') {
      hold(tab,'Resolve the edition or tracking conflict first.');continue;
    }
    const group=request.get(local.sourceKey)??{local,items:[]};
    group.items.push({tab,original});
    request.set(local.sourceKey,group);
  }
  if (!request.size) return results;
  const capabilities=await readSavedWorkCapabilities(account);
  if (capabilities?.readingBatch!==true) throw new Error('The Website cannot verify saved reading for cleanup.');
  const limit=readbackLimit(capabilities), groups=[...request.values()];
  for (let i=0;i<groups.length;i+=limit||1) {
    const chunk=groups.slice(i,i+(limit||1));
    const bulk=limit?await readInventoryBatch(account,chunk.map(({local:{trackingId,sourceKey}})=>({trackingId,sourceKey}))):null;
    for (const {local,items} of chunk) {
      const {trackingId,sourceKey,mediaId}=local;
      const view=bulk?bulk.get(sourceKey):await readReadingInventory(account,trackingId,1).catch(error=>{
        if (error.status!==404) throw error;
      });
      const row=matchingSource(view,{...local,trackingRevision:local.revision});
      if (!row||!safeRevision(row.sourceRevision,local.sourceRevision)) {
        for (const {tab} of items) hold(tab,'The current owner, work or source could not be verified.');
        continue;
      }
      const {binding}=view;
      const linked=local.state==='linked'&&local.workState==='identified'&&binding.workState==='identified'&&
        row.resolution==='identified'&&local.resolution==='identified';
      const provisional=['tentative','deferred'].includes(local.state)&&local.workState==='details-under-review'&&
        binding.workState==='details-under-review'&&pendingResolutions.has(row.resolution)&&row.resolution===local.resolution;
      if (!linked&&!provisional) {
        for (const {tab} of items) hold(tab,'The catalog decision changed or needs review.');
        continue;
      }
      const key=({url,chapter,observedAt})=>observedKey({resumeUrl:url,resumeChapter:chapter,observedAt});
      const wanted=new Set(items.filter(item=>item.original.observedAt).map(item=>key(item.original)));
      const confirmed=await readEvents(account,local,bulk&&view,wanted);
      for (const {tab,original} of items) {
        const exact=original.observedAt?confirmed.has(key(original)):row.resumeUrl===original.url&&
          (row.progress?.resumeChapter??row.resumeChapter??null)===(original.chapter??null);
        if (!exact||!readerPosition(original.url,original.chapter,row)) {
          hold(tab,'The exact URL and chapter were not returned by the account.');continue;
        }
        results.set(tab.id,{trackingId,mediaId,sourceKey,revision:binding.trackingRevision,sourceRevision:row.sourceRevision,
          ...(provisional&&{reason:'The catalog match is not verified yet.'}),
          pending:provisional,catalog:provisional?'Pending match':'Identified'});
      }
    }
  }
  return results;
}
