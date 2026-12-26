import {get,transaction} from './db.js';
import {accountKey,privateRulesForAccount,visibleToAccount} from './account-scope.js';
import {aniListUrl,webUrl} from './archive.js';
import {describe,describeOfficialReader} from './adapters.js';
import {matchReadingSource,readExactResume,saveExactResume,saveReviewedReading} from './account.js';
import {safeChapter} from './private-chapters.js';

const reviewed = new Map();
const CAP = 24;
const expiresMs = 5 * 60_000;
export const validTrackingId = id => typeof id === 'string' && /^[a-f\d]{24}$/i.test(id);

export function exactResumeDestination(record) {
  const source = record?.source, chapter = record?.chapter;
  const url = webUrl(record?.url), origin = webUrl(source?.origin);
  const viz = source?.origin === 'https://www.viz.com' && source.pattern === 'viz-shonen-jump';
  if (!url || !origin || aniListUrl(url) || url.href !== record.url || origin.protocol !== 'https:' || origin.port ||
      !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/i.test(origin.hostname) || /\.(?:local|localhost)$/i.test(origin.hostname) ||
      url.origin !== origin.origin || origin.origin !== source.origin || url.hash || url.href.includes('#') ||
      (url.href.includes('?') && !(viz && url.search === '?action=read')) || /%(?:2f|5c|00)/i.test(url.pathname) ||
      !safeChapter(chapter) || typeof source.series !== 'string' ||
      !/^[a-z0-9][a-z0-9_-]{0,179}$/i.test(source.series) ||
      typeof source.pattern !== 'string' || source.pattern.length > 400) return null;
  if (viz) {
    const official = describeOfficialReader(url);
    return official?.key === 'reading:viz:'+source.series && official.chapter === chapter ? url.href : null;
  }
  const [prefix,middle,suffix,...rest] = source.pattern.split('([^/]+)');
  if (rest.length || !/^\^\/(?:[a-z0-9_-]+\/)*$/i.test(prefix) || !middle || !suffix) return null;
  const optional = middle.startsWith('(?:');
  if (!/^\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]*$/i.test(optional ? middle.slice(3) : middle) ||
      !(optional ? [')?$' , ')?/?$'].includes(suffix) : ['$', '/?$'].includes(suffix))) return null;
  const match = new RegExp(source.pattern,'i').exec(url.pathname);
  if (match?.[1] !== source.series || !match[2]) return null;
  try { return decodeURIComponent(match[2]) === chapter ? url.href : null; }
  catch { return null; }
}

export function exactHostAlternate(record) {
  const original = webUrl(exactResumeDestination(record)), next = webUrl(record?.alternateUrl);
  if (!original || !next || original.protocol !== next.protocol || next.port || next.hostname === original.hostname ||
      next.pathname !== original.pathname || record.source.pattern === 'viz-shonen-jump') return null;
  return exactResumeDestination({...record,url:record.alternateUrl,source:{...record.source,origin:next.origin}});
}

export async function openExactReadingResume(account,id,{read = readExactResume,open = url => chrome.tabs.create({url}),alternate = false,
  offerRecovery = false} = {}) {
  if (!validTrackingId(id)) throw new Error('Select a saved reading title.');
  const result = await read(account,id);
  const target = result?.state === 'exact' && (alternate ? exactHostAlternate(result.resume) : exactResumeDestination(result.resume));
  if (!target && offerRecovery && !alternate && ['unmatched','stale'].includes(result?.state)) {
    return {opened:false,recovery:true,stale:result.state === 'stale'};
  }
  if (!target) throw new Error(result?.state === 'stale' ?
    'The saved link no longer matches current progress. Review and save the current reader link again.' :
    'No verified exact reader link is saved for this title.');
  await open(target);
  return {opened:true,chapter:result.resume.chapter};
}

export async function inspectExactReadingResume(account,id) {
  const result = await readExactResume(account,id);
  return {state:result.state,alternate:result.state === 'exact' && Boolean(exactHostAlternate(result.resume))};
}

async function reviewedSaveDraft(account,id,{mediaId,kind,includeAlternate} = {}) {
  const owner = accountKey(account);
  const [entry,settings,pending] = await Promise.all([get('entries',id),get('settings','preferences'),get('outbox',id)]);
  if (!entry || entry.kind !== 'reading' || !visibleToAccount(entry,owner) || entry.account?.deleted || entry.account?.privateReading) {
    throw new Error('Choose a reading title owned by this library.');
  }
  if (pending) throw new Error('Finish syncing this title’s pending account edits before saving its reader link.');
  const {resumeUrl,current,completed} = entry.progress ?? {};
  const url = webUrl(resumeUrl);
  if (!url || !safeChapter(current) || !entry.references?.some(ref => ref.url === resumeUrl && ref.chapter === current)) {
    throw new Error('Save a current chapter and exact URL from this title’s captured references first.');
  }
  const official = describeOfficialReader(url);
  let selected, resume;
  if (mediaId) {
    if (!validTrackingId(mediaId) || !official?.key.startsWith('reading:viz:') || official.chapter !== current) throw new Error('This exact save requires a verified VIZ edition.');
    const match = await matchReadingSource(entry,account);
    selected = match.outcome === 'exact' && match.matches.find(item => item.id === mediaId);
    if (!selected) throw new Error('The selected edition no longer matches the source ID.');
    resume = {source:{origin:url.origin,series:official.key.slice('reading:viz:'.length),pattern:'viz-shonen-jump'},chapter:current,url:resumeUrl};
  } else {
    const rules = privateRulesForAccount(settings,owner);
    const rule = rules.find(item => item.origin === url.origin) ?? rules.find(item => item.alias?.origin === url.origin);
    const pattern = rule?.origin === url.origin ? rule.path : rule?.alias?.path;
    if (!pattern || !['MANGA','MANHWA','MANHUA','WEBCOMIC','BOOK'].includes(kind)) {
      throw new Error('Choose a reading kind and save an exact reader rule for the captured chapter first.');
    }
    const prefix = pattern.split('([^/]+)')[0].slice(1);
    const series = url.pathname.slice(prefix.length).split('/')[0];
    resume = {source:{origin:url.origin,series,pattern},chapter:current,url:resumeUrl};
    const sourceMatch = exactResumeDestination(resume) && describe(url.href,null,[rule]);
    if (!sourceMatch || !entry.identities.includes(sourceMatch.key)) throw new Error('This source does not match the captured title.');
  }
  if (!exactResumeDestination(resume) || (completed && !safeChapter(completed))) throw new Error('The source cannot safely bind this exact chapter.');
  const alternates = (entry.references ?? []).filter(ref => ref.chapter === current && exactHostAlternate({...resume,alternateUrl:ref.url}));
  if (includeAlternate && alternates.length !== 1) throw new Error('Capture and review one exact alternate on the same chapter path first.');
  if (includeAlternate) resume.alternateUrl = alternates[0].url;
  const patch = {status:['reading','planning','completed','paused','dropped','on-hold','repeating'].includes(entry.personalStatus) ? entry.personalStatus : 'reading',
    resumeChapter:current,...(completed && {completedChapter:completed})};
  const title = selected?.title ?? entry.title;
  return {title,alternate:alternates.length === 1 ? alternates[0].url : null,fields:{confirmed:true,
    ...(selected ? {mediaId:selected.id} : {localId:entry.account?.exactLocalId ?? id,title,kind}),patch,resume}};
}

export async function prepareReviewedReadingSave(account,id,selection) {
  const draft = await reviewedSaveDraft(account,id,selection);
  if (reviewed.size >= CAP) reviewed.delete(reviewed.keys().next().value);
  const review = crypto.randomUUID();
  reviewed.set(review,{id,owner:accountKey(account),selection,fields:draft.fields,expires:Date.now()+expiresMs});
  return {...draft,review};
}

export async function confirmReviewedReadingSave(account,id,review) {
  const saved = reviewed.get(review);
  const key = accountKey(account);
  if (!saved?.fields || saved.expires < Date.now() || saved.owner !== key || saved.id !== id) throw new Error('Review the reading save again.');
  const draft = await reviewedSaveDraft(account,id,saved.selection);
  if (JSON.stringify(draft.fields) !== JSON.stringify(saved.fields)) throw new Error('The saved chapter changed. Review it again.');
  const result = await saveReviewedReading(account,draft.fields,review);
  if (!validTrackingId(result?.id) || !validTrackingId(result.mediaId) || !Number.isSafeInteger(result.revision)) throw new Error('The website did not confirm the save.');
  await transaction(['entries'],'readwrite',async store => {
    const table = store('entries');
    const entry = await table.get(id);
    if (!entry || !visibleToAccount(entry,key)) return;
    entry.account = {...entry.account,key,trackingId:result.id,mediaId:result.mediaId,baseRevision:result.revision,exactSaved:true,
      ...(draft.fields.localId && {exactLocalId:draft.fields.localId})};
    await table.put(entry);
  });
  reviewed.delete(review);
  return result;
}

async function exactSourceFromEntry(account, id) {
  const owner = accountKey(account);
  const [entry,settings] = await Promise.all([get('entries',id),get('settings','preferences')]);
  if (!entry || entry.kind !== 'reading' || !visibleToAccount(entry,owner) || entry.account?.key !== owner ||
      !validTrackingId(entry.account?.trackingId) || entry.account.deleted ||
      !Number.isSafeInteger(entry.account.baseRevision) || entry.account.baseRevision < 0) {
    throw new Error('Link and sync this title to an existing reading entry first.');
  }
  const {resumeUrl,current} = entry.progress ?? {};
  const url = webUrl(resumeUrl);
  const rule = url && privateRulesForAccount(settings,owner).find(rule => rule.origin === url.origin);
  if (!rule || !entry.references?.some(ref => ref.url === resumeUrl)) {
    throw new Error('Save a matching exact chapter from a configured reader first.');
  }
  // Probe the bounded expression independently before calling the general adapter.
  const [prefix,middle,suffix,...rest] = rule.path.split('([^/]+)');
  if (rest.length || !/^\^\/(?:[a-z0-9_-]+\/)*$/i.test(prefix) || !middle || !suffix ||
      !/^\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]*$/i.test(middle.startsWith('(?:') ? middle.slice(3) : middle) ||
      !(middle.startsWith('(?:') ? [')?$', ')?/?$'].includes(suffix) : ['$', '/?$'].includes(suffix))) {
    throw new Error('This source cannot safely bind the exact chapter URL.');
  }
  const captured = new RegExp(rule.path,'i').exec(url.pathname);
  const resume = {source:{origin:url.origin,series:captured?.[1],pattern:rule.path},chapter:current,url:resumeUrl};
  const matched = exactResumeDestination(resume) && describe(url.href,null,[rule],{allowAliases:false});
  if (!matched?.key || !entry.identities?.includes(matched.key)) throw new Error('The saved reader URL does not match this title and chapter.');
  return {owner,id,trackingId:entry.account.trackingId,baseRevision:entry.account.baseRevision,resume};
}

export async function reviewExactReadingResume(account,id) {
  const source = await exactSourceFromEntry(account,id);
  const current = await readExactResume(account,source.trackingId);
  if (!Number.isSafeInteger(current?.sourceRevision) || current.sourceRevision < 0) {
    throw new Error('This version of OmniList cannot save an exact reader link.');
  }
  if (reviewed.size >= CAP) reviewed.delete(reviewed.keys().next().value);
  const reviewId = crypto.randomUUID();
  reviewed.set(reviewId,{...source,sourceRevision:current.sourceRevision,expires:Date.now()+expiresMs});
  return {id:reviewId,url:source.resume.url,chapter:source.resume.chapter,replacing:current.sourceRevision>0};
}

export async function confirmExactReadingResume(account,id,reviewId) {
  const draft = reviewed.get(reviewId);
  if (!draft || draft.expires < Date.now() || draft.owner !== accountKey(account) || draft.id !== id) {
    throw new Error('Review the current saved reader link before sharing it.');
  }
  const current = await exactSourceFromEntry(account,id);
  if (current.trackingId !== draft.trackingId || current.baseRevision !== draft.baseRevision ||
      JSON.stringify(current.resume) !== JSON.stringify(draft.resume)) {
    reviewed.delete(reviewId);
    throw new Error('The saved source or progress changed. Review the current reader link again.');
  }
  await saveExactResume(account,draft.trackingId,{
    confirmed:true,baseRevision:draft.baseRevision,sourceRevision:draft.sourceRevision,resume:draft.resume,
  },reviewId);
  reviewed.delete(reviewId);
  return {saved:true,chapter:draft.resume.chapter};
}
