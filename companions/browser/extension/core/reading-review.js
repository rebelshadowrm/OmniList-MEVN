import {accountKey,privateRulesForAccount,visibleToAccount} from './account-scope.js';
import {readingBatchRequest,readInventoryBatch} from './account.js';
import {describe,isOfficialReader} from './adapters.js';
import {digest,webUrl} from './archive.js';
import {cleanupPreview,closePreview,inspectBrowser} from './browser.js';
import {get,put,transaction} from './db.js';
import {readReadingShelf,sourceId} from './linked-reading.js';
import {resolveMangaKSeries,describeMangaKCapture,mangaK,legacyReader,mangaKLocator,mangaKPage,mangaKResume} from './mangak-migration.js';
import {readerEntry} from './reader-library.js';
import {readerPosition} from './reader-position.js';
import {furthestObservation,publicMetadata} from './reading-batch.js';
import {verifyReadingBinding,verifiedReadingCleanup} from './reading-evidence.js';
import {safeReaderUrl} from './reading-links.js';
import {publicReadingText,readingLookupKey} from './reading-lookup.js';
import {restrictReadingArchive,saveReadingRecovery} from './reading-recovery.js';

const planId=(owner,automatic=false)=>(automatic?'reading-automatic|':'reading-review|')+owner;
const sourcePrefix=owner=>'reading-batch|'+owner+'|source|';
const objectId=value=>typeof value==='string'&&/^[a-f0-9]{24}$/u.test(value);
const revision=value=>Number.isSafeInteger(value)&&value>=0;
const changed=()=>new Error('Reading matches changed. Preview again before saving or closing any tabs.');
const reasonText={
  'invalid-position':'The chapter or reader address could not be verified.',
  'no-catalog-match':'No matching edition in the catalog.',
  'mixed-source':'The reader may combine several editions.',
  'identity-review':'The account or catalog has conflicting records.',
  'source-changed':'The linked title has changed. Check the saved source.',
  'match-changed':'The match changed after preview. Preview again.',
  'no-match':'No matching edition was found.',
  incomplete:'More catalog information is needed.',
  separate:'You chose to keep this source separate.',
  ambiguous:'Compare the saved editions in Conflicts.',
};
const explain=reason=>reasonText[reason]??'Check the saved source before continuing.';
const slugTitle=series=>series.replace(/[-_]+/gu,' ').replace(/(^|\s)\p{Letter}/gu,v=>v.toUpperCase()).trim();
const eventFor=(url,chapter,observedAt)=>({resumeUrl:url,resumeChapter:chapter,observedAt});
const validTime=value=>Number.isFinite(Date.parse(value))&&Date.parse(value)<=Date.now()+60000;
const cleanMetadata=group=>{
  // The page title of an arbitrary tab is never sent. Use structured reader
  // metadata from a previous capture when available, or the reader's slug.
  const {metadata,entry,prior,parsed}=group;
  const title=metadata?.metadata?.title??prior?.row.title??entry?.title??parsed.title;
  const aliases=[...entry?.aliases??[],...group.previousTitles??[],parsed.title].filter(alias=>readingLookupKey(alias)!==readingLookupKey(title));
  const evidence=metadata&&{...metadata,aliases:[...metadata.aliases??[],...aliases]};
  const fields=publicMetadata({title,aliases},evidence,true)??publicMetadata({title:parsed.title},null,true);
  if (fields) {
    fields.aliases=fields.aliases.slice(0,16);
    fields.creators=fields.creators.slice(0,16);
  }
  return fields;
};

export function parseReadingPosition(raw,rules=[]) {
  const url=safeReaderUrl(raw);
  if (url?.protocol!=='https:'||url.href!==raw) return;
  const locator=mangaKLocator(url);
  // Preserve custom MangaK paths. Only convert a recognized legacy chapter.
  const value=locator?.legacy?mangaKResume(raw,locator.root):raw;
  const target=webUrl(value);
  if (!target) return;
  const page=mangaKPage(target);
  if (page&&!page.chapter||target.origin===mangaK&&target.pathname.startsWith('/titles/')&&!page) return;
  const manhua=target.origin==='https://manhuaus.com'&&!target.search&&!target.hash&&
    /^\/manga\/[a-z0-9][a-z0-9_-]{0,179}\/chapter-\d+(?:\.\d+)?\/?$/i.test(target.pathname);
  const custom=describe(value,null,manhua?[...rules,{host:'manhuaus.com',origin:target.origin,kind:'reading',
    path:'^/manga/([^/]+)/chapter-([^/]+)/?$'}]:rules,{allowAliases:false});
  const native=page?.chapter&&{kind:'reading',sourceSeriesId:page.series,
    key:'reading:mangak.io:'+(page.pattern?page.series:page.series.toLowerCase()),
    title:slugTitle(page.slug),chapter:page.chapter,rule:{path:page.pattern}};
  const parsed=page?.pattern?native:custom?.chapter?custom:native||describeMangaKCapture(target);
  if (parsed?.kind!=='reading'||!parsed.chapter) return;
  let series=parsed.sourceSeriesId??parsed.key.split(':').at(-1);
  let pattern=parsed.rule?.path??(parsed.key.startsWith('reading:viz:')?'viz-shonen-jump':undefined);
  let chapter=parsed.displayChapter??parsed.chapter;
  const manga=target.origin===mangaK||legacyReader(target.origin);
  if (manga) {
    const known=/^\/(?:manga\/)?([a-z0-9][a-z0-9_-]{0,179})\/((?:vol-\d+-)?(?:chapter-|ch-|extra-)([a-z0-9._-]+))\/?$/i.exec(target.pathname);
    if (known) {
      series=known[1];
      if (parsed.title==='MangaK series') parsed.title=slugTitle(series);
      if (chapter===known[2]&&/^chapter-|^ch-/iu.test(chapter)) chapter=known[3];
      if (pattern==='^/(?:manga/)?([^/]+)/chapter-([^/]+)/?$') {
        pattern=target.pathname.startsWith('/manga/')?'^/manga/([^/]+)/chapter-([^/]+)/?$':'^/([^/]+)/chapter-([^/]+)/?$';
      }
    }
  }
  const recipe={origin:target.origin,series,pattern};
  if (!readerPosition(value,chapter,recipe)||!readerPosition(raw,chapter,locator?.legacy?undefined:recipe)) return;
  return {parsed,recipe,chapter,value,root:page?.root??locator?.root,key:target.origin+'|'+parsed.key};
}

// A series landing page can be explicitly added to Plan to Read. It is
// never an observation, a Resume button, or a candidate for closing.
export function parseSeriesPage(raw) {
  const url=safeReaderUrl(raw);
  if (!url||url.href!==raw||url.search||url.hash) return;
  const locator=mangaKLocator(url);
  const value=locator?.legacy?mangaKResume(raw,locator.root):raw;
  const page=mangaKPage(webUrl(value));
  if (!page||page.chapter) return;
  const series=page.series;
  const parsed={kind:'reading',title:slugTitle(page.slug),key:'reading:mangak.io:'+
    (page.root.startsWith(mangaK+'/titles/')?series:series.toLowerCase())};
  return {value,parsed,root:page.root,recipe:{origin:mangaK,series},key:mangaK+'|'+parsed.key};
}

export function hostedSourceIndex(shelf) {
  const lookup=new Map();
  for (const row of shelf) for (const source of row.sources) {
    if (!sourceId(source.sourceKey)) continue;
    lookup.set(source.sourceKey,{source,row});
    for (const {url} of [source,...source.positions]) {
      if (!url||!safeReaderUrl(url)) continue;
      if (lookup.has(url)&&lookup.get(url)?.source?.sourceKey!==source.sourceKey) lookup.set(url,null);
      else lookup.set(url,{source,row});
    }
  }
  return lookup;
}

async function lookupSeries(root,scan,owner) {
  const key='mangak-metadata|'+owner+'|'+root;
  const cached=await get('settings',key);
  if (cached?.until>Date.now()&&cached.status) return cached;
  if (scan.denied) return {status:'permission-needed'};
  if ((scan.requests??0)>=20||scan.throttled) {
    scan.deferred=(scan.deferred??0)+1;
    return {status:'deferred'};
  }
  scan.requests=(scan.requests??0)+1;
  const result=await resolveMangaKSeries(root).catch(()=>({status:'network-error'}));
  if (result.status==='permission-needed') {scan.denied=true;scan.requests--;return result;}
  if (result.status==='blocked'&&[401,403].includes(result.http)) scan.denied=true;
  if (result.status==='blocked'&&[429,503].includes(result.http)) {
    const delay=Number(result.retryAfter)*1000||Date.parse(result.retryAfter)-Date.now();
    scan.throttled=Number.isFinite(delay)&&delay>0?Math.min(delay,86400000):900000;
    scan.deferred=(scan.deferred??0)+1;
    return {status:'deferred'};
  }
  if (result.evidence) scan.recovered=(scan.recovered??0)+1;
  await put('settings',{id:key,until:Date.now()+(result.evidence?86400000:900000),...result});
  return result;
}

async function convertedMetadata(group,scan,owner) {
  if (!scan.lookupMangaK||group.converted||group.metadata?.metadata?.title||!group.root||
      !globalThis.chrome?.webRequest?.onHeadersReceived) return;
  const page=mangaKPage(webUrl(group.root));
  if (!page||!page.root.startsWith(mangaK+'/titles/')&&page.root!==mangaK+'/'+page.slug) return;
  const result=await lookupSeries(group.root,scan,owner);
  if (result.evidence) {group.converted=true;group.metadata=result.evidence;}
}

export async function readingCandidates(owner,archive,shelf,{entries,rules,sources,edits,scan={},automatic=false,resolveSeries=globalThis.chrome?.webRequest?.onHeadersReceived&&lookupSeries}) {
  const lookup=hostedSourceIndex(shelf);
  const local=new Map(sources.map(item=>[item.id,item]));
  const pending=new Set(edits.map(item=>item.sourceKey));
  const normal=new Set(archive.windows.filter(window=>window.type==='normal').map(window=>window.id));
  const groups=new Map(),landingPages=new Map();
  Object.assign(scan,{chapters:0,series:0,unsupported:0});
  const reader=raw=>{
    const url=safeReaderUrl(raw);
    return url&&(url.origin===mangaK||legacyReader(url.origin)||isOfficialReader(url.origin)||
      rules.some(rule=>rule.origin===url.origin||!rule.origin&&rule.host===url.hostname));
  };
  const conversions=new Map();
  async function add(raw,entry,ref,tab) {
    const original=parseReadingPosition(raw,rules)??parseSeriesPage(raw);
    const legacy=original&&legacyReader(webUrl(raw)?.origin);
    let resolved;
    if (legacy&&resolveSeries) {
      if (!conversions.has(original.root)) conversions.set(original.root,await resolveSeries(original.root,scan,owner));
      resolved=conversions.get(original.root);
      if (automatic&&resolved.status==='deferred') return;
    }
    // Keep previously bound source keys stable. New aliases share one group
    // with the current series, including its exact chapter observations.
    const target=resolved?.evidence&&!lookup.has(original.value)&&!lookup.has(raw)&&
      !lookup.has(await digest([original.recipe.origin,original.parsed.key]))&&mangaKResume(raw,resolved.root);
    const valueToRead=target||raw;
    function attach(group) {
      if (!legacy) return;
      group.converted=true;
      if (resolved?.evidence) {
        group.metadata=resolved.evidence;
        (group.previousTitles??=new Set()).add(original.parsed.title);
      }
    }
    const found=original?.chapter&&(target?parseReadingPosition(target,rules):original);
    if (!found) {
      const page=parseSeriesPage(valueToRead);
      if (!page) {
        if (tab&&reader(raw)) scan.unsupported++;
        return;
      }
      const group=landingPages.get(page.key)??{...page,tabIds:[],entries:new Set(),originals:new Set()};
      attach(group);
      if (entry) {group.entry??=entry;group.entries.add(entry.id);}
      if (tab) {group.tabIds.push(tab.tabId);group.originals.add(raw);scan.series++;}
      landingPages.set(page.key,group);
      return;
    }
    if (tab) scan.chapters++;
    const {parsed,key,value,chapter,recipe}=found;
    const group=groups.get(key)??{...found,positions:new Map(),originals:new Map(),entries:new Set(),
      tabIds:[],priorKeys:new Set(),active:new Set(),captured:false};
    groups.set(key,group);
    attach(group);
    const stored=lookup.has(value)?lookup.get(value):lookup.get(raw);
    if (raw!==value&&lookup.has(raw)&&lookup.has(value)&&lookup.get(raw)?.source.sourceKey!==stored?.source.sourceKey) group.disputed=true;
    if (stored) group.priorKeys.add(stored.source.sourceKey);
    else if (stored===null) group.disputed=true;
    const entryDate=ref?.captures?.find(item=>validTime(item.capturedAt))?.capturedAt??entry?.createdAt;
    const observedAt=tab?.capturedAt??(validTime(entryDate)?new Date(entryDate).toISOString():archive.capturedAt);
    if (entry) {
      group.captured=true;
      group.entries.add(entry.id);
      if (entry.progress?.resumeUrl===raw) group.active.add(value);
      group.entry??=entry;
      const metadata=entry.readingMetadata;
      if (metadata?.origin===recipe.origin&&metadata.series===recipe.series) {
        group.metadata={metadata,creators:metadata.creators,aliases:metadata.aliases};
      }
    }
    if (tab) {
      group.tabIds.push(tab.tabId);
      group.originals.set(raw,{url:raw,chapter,observedAt});
    }
    const event=eventFor(value,chapter,observedAt);
    if (!group.positions.has(value)||tab) group.positions.set(value,event);
    if (parsed.kind!=='reading'||recipe.series!==group.recipe.series||recipe.origin!==group.recipe.origin) group.disputed=true;
  }
  for (const row of entries) {
    if (row.kind!=='reading'||row.account?.deleted||!visibleToAccount(row,owner)) continue;
    const entry=readerEntry(row);
    if (!entry) continue;
    const refs=new Map(entry.references.map(ref=>[ref.url,ref]));
    for (const raw of new Set([entry.progress?.resumeUrl,entry.resumeCandidate?.url,...refs.keys()])) if (raw) await add(raw,entry,refs.get(raw));
  }
  for (const tab of archive.tabs) {
    if (normal.has(tab.windowId)&&!tab.pendingUrl&&tab.url) await add(tab.url,null,null,tab);
  }
  const rows=[];
  for (const [key,group] of landingPages) {
    if (groups.has(key)) continue;
    const {value,recipe,parsed,tabIds,entries,originals}=group;
    const sourceKey=await digest([recipe.origin,parsed.key]);
    const prior=lookup.get(sourceKey);
    const needsLookup=automatic&&prior?.source.resolution==='not-searched'&&prior.source.url===value;
    if ((!needsLookup&&(lookup.has(value)||lookup.has(sourceKey)))||pending.has(sourceKey)) continue;
    await convertedMetadata(group,scan,owner);
    const fields=cleanMetadata(group);
    if (!fields) continue;
    rows.push({sourceKey,title:fields.title,site:new URL(value).hostname,root:group.root,
      url:value,positions:0,tabIds,entryIds:[...entries],originals:[...originals].map(url=>({url})),
      captured:entries.size>0,state:'series',seriesOnly:true,
      reason:'Series page only. No chapter will be set and the tab will stay open.',
      capture:{sourceKey,...fields,source:{resumeUrl:value,series:recipe.series},progress:{},status:'planning'}});
  }
  for (const group of groups.values()) {
    const {recipe,parsed,root,originals,positions,entries,active,tabIds,priorKeys}=group;
    const canonical=await digest([recipe.origin,parsed.key]);
    if (lookup.has(canonical)) priorKeys.add(canonical);
    const sourceKey=[...priorKeys][0]??canonical;
    const prior=group.prior=lookup.get(sourceKey);
    const saved=local.get(sourcePrefix(owner)+sourceKey);
    if (!group.metadata&&saved?.sourceEvidence?.metadata?.title&&saved.root===root&&root) group.metadata=saved.sourceEvidence;
    const events=[...positions.values()];
    const selected=positions.get(prior?.source.url)??(active.size===1?positions.get([...active][0]):null)??latestChapter(events);
    const row={sourceKey,title:parsed.title,site:new URL(group.value).hostname,root,
      entryIds:[...entries],tabIds,originals:[...originals.values()],captured:group.captured,
      chapter:selected?.resumeChapter,url:selected?.resumeUrl,positions:events.length,state:'held'};
    // Manual cleanup can reverify an open tab. Startup must never replay a
    // saved position as a new observation or undo a later resume choice.
    // The account summary only includes recent chapters. Also remember older
    // observations verified against this account, tracking row and edition.
    const binding=saved?.binding;
    const verified=automatic&&prior&&binding&&binding.trackingId===prior.row.trackingId&&
      binding.mediaId===prior.row.mediaId&&binding.sourceRevision<=prior.source.sourceRevision;
    const remembered=prior?[prior.source,...prior.source.positions,...(verified?saved.observations??[]:[])]:[];
    const observed=event=>remembered.some(item=>item.url===event.resumeUrl&&item.chapter===event.resumeChapter);
    if ((automatic||!tabIds.length)&&prior?.source.resolution==='identified'&&priorKeys.size===1&&!group.disputed&&
        events.every(observed)) continue;
    rows.push(row);
    if (priorKeys.size>1||group.disputed) {row.reason='Several saved sources share this position.';continue;}
    if (prior?.source.resolution==='ambiguous') {
      row.state=prior.source.batchId?'decision':'held';
      row.reason=prior.source.batchId?explain('ambiguous'):'The available editions need to be refreshed.';
      continue;
    }
    await convertedMetadata(group,scan,owner);
    const fields=cleanMetadata(group);
    row.title=fields?.title??parsed.title;
    const needsLookup=automatic&&prior?.source.resolution==='not-searched';
    if (!needsLookup&&prior&&(!group.converted||!group.metadata?.metadata?.title||saved?.sourceEvidence)&&['not-searched','no-match','incomplete','authentication-required','retryable','separate'].includes(prior.source.resolution)&&
        events.every(observed)) {
      row.state='saved';row.mediaId=prior.row.mediaId;
      row.reason=lookupMessage(prior.source.resolution);
      continue;
    }
    if (!selected||active.size>1||pending.has(sourceKey)||saved?.resumeChoiceNeeded) {
      row.reason='Choose a reading position or finish the pending edit first.';continue;
    }
    if (!fields||!publicReadingText(fields.title)) {row.reason='Choose a title before matching this source.';continue;}
    const observations=automatic&&prior?events.filter(event=>!observed(event)):events;
    if (automatic&&prior) row.current={trackingId:prior.row.trackingId,mediaId:prior.row.mediaId,sourceRevision:prior.source.sourceRevision};
    const source={resumeUrl:selected.resumeUrl,series:recipe.series,...(recipe.pattern&&{chapterPattern:recipe.pattern}),
      observations:observations.length?observations:events};
    if (root) source.seriesUrl=root;
    const progress={resumeChapter:selected.resumeChapter};
    const activity=group.entry?.progress;
    if (activity?.resumeUrl===selected.resumeUrl&&validTime(activity.lastRead)) {
      progress.observedAt=new Date(activity.lastRead).toISOString();
    }
    if (group.converted&&group.metadata) row.sourceEvidence=group.metadata;
    const page=mangaKPage(webUrl(selected.resumeUrl));
    const chapter=page?.display??selected.resumeChapter;
    const started=Number(chapter.match(/^\d+(?:\.\d+)?(?=-|$)/)?.[0])>0;
    row.capture={sourceKey,...fields,source,progress,
      status:started?'reading':'planning'};
    row.state=needsLookup?'unmatched':'preview';
  }
  const occurrences=new Map();
  for (const row of rows) occurrences.set(row.sourceKey,(occurrences.get(row.sourceKey)??0)+1);
  for (const row of rows) if (occurrences.get(row.sourceKey)>1) {
    row.state='held';row.reason='Several readers report different positions for the same source.';
  }
  return rows;
}

// Compare ordinary chapter numbers on redirects but retain the full token
// for storage and verification. Extras, volumes and ties still need review.
function latestChapter(events) {
  const ranked=events.map(item=>{
    const page=mangaKPage(webUrl(item.resumeUrl));
    return page?.pattern&&page.chapter===item.resumeChapter&&/^[a-z0-9]{8}-(chapter-|ch-)/i.test(page.chapter)?
      {...item,resumeChapter:page.display}:item;
  });
  const best=furthestObservation(ranked);
  return best&&events[ranked.indexOf(best)];
}

function capturePart(row) {
  if (row.importId) return row.capture;
  const {capture}=row;
  if (row.seriesOnly) return capture;
  const observations=capture.source.observations.slice(row.offset??0,(row.offset??0)+50);
  return {...capture,source:{...capture.source,observations}};
}
export function nextChunk(rows) {
  const encoder=new TextEncoder(),chunk=[];
  let size=0;
  for (const row of rows) {
    const bytes=encoder.encode(JSON.stringify(capturePart(row))).length+500;
    if (chunk.length===50||chunk.length&&size+bytes>3600000) break;
    chunk.push(row);size+=bytes;
  }
  return chunk;
}

async function checkMatches(account,rows) {
  const payload={savedWorkRevision:1,allowProviders:false,captures:rows.map(capturePart)};
  let page;
  try {page=await readingBatchRequest(account,'/preview',{method:'POST',payload});}
  catch (failure) {
    // Isolate a rejected URL recipe without losing the other comparisons.
    if (failure.status!==400) throw failure;
    if (rows.length>1) {
      const mid=Math.ceil(rows.length/2);
      await checkMatches(account,rows.slice(0,mid));
      await checkMatches(account,rows.slice(mid));
    } else {
      rows[0].state='held';rows[0].reason='The Website rejected this chapter or reader rule.';
    }
    return;
  }
  if (page?.ownerId!==account.userId||!Array.isArray(page.rows)||page.rows.length!==rows.length) throw changed();
  for (const [index,row] of rows.entries()) {
    const match=page.rows[index];
    if (match?.sourceKey!==row.sourceKey||!['ready','held','unmatched','ambiguous'].includes(match.state)) throw changed();
    row.state=match.state;
    const append=match.positions;
    if (row.current&&match.state==='held'&&append?.positionsOnly===true&&append.sourceKey===row.sourceKey&&
        objectId(append.trackingId)&&append.trackingId===row.current.trackingId&&objectId(append.mediaId)&&
        append.mediaId===row.current.mediaId&&revision(append.mediaRevision)&&revision(append.sourceRevision)&&
        append.sourceRevision===row.current.sourceRevision) {
      row.expected=append;
      row.state='ready';
      row.existing=true;
      continue;
    }
    if (match.state==='ready') {
      const {sourceKey,mediaId,mediaRevision,trackingId,sourceRevision}=match;
      if (!objectId(mediaId)||!revision(mediaRevision)||!revision(sourceRevision)||
          !(trackingId===null||objectId(trackingId))||typeof match.title!=='string'||!match.title) throw changed();
      row.expected={sourceKey,mediaId,mediaRevision,trackingId,sourceRevision};
      row.title=match.title;
      row.existing=Boolean(trackingId);
    } else row.reason=match.state==='ambiguous'?'Several editions match. You can send this source for a decision.':explain(match.reason);
  }
}

const lookupMessage=resolution=>({
  'not-searched':'Saved. No external catalog search has run.',
  'no-match':'Saved. No matching edition was found.',
  'authentication-required':'Saved. The catalog requires sign-in.',
  retryable:'Saved. Waiting to retry the catalog search.',
}[resolution]??'Saved. The catalog search was inconclusive.');
const phaseOrder=['ready','verified','ambiguous','decision','unmatched','series','queued','saved','held','failed','skipped'];
function visiblePlan(plan) {
  if (!plan) return null;
  const rows=plan.rows.map(({sourceKey,title,chapter,url,site,state,reason,positions,tabIds,captured,existing,originals,root,mediaId})=>
    ({sourceKey,title,chapter,url,site,state,reason,positions,tabCount:tabIds.length,captured,existing,root,mediaId,
      converted:originals.some(item=>legacyReader(webUrl(item.url)?.origin))}));
  rows.sort((a,b)=>phaseOrder.indexOf(a.state)-phaseOrder.indexOf(b.state)||a.title.localeCompare(b.title));
  return {token:plan.token,createdAt:plan.archive.capturedAt,rows,task:plan.task?.mode,scan:plan.scan,
    saved:rows.filter(row=>row.state==='verified').length,closed:plan.closed,
    completedBatches:plan.completedBatches??0,totalBatches:plan.totalBatches,waiting:plan.waiting?.length??0,
    retryAt:plan.task?.retryAt};
}

async function activePlan(account,token,automatic=false) {
  const owner=accountKey(account);
  const plan=await get('settings',planId(owner,automatic));
  if (!plan||plan.owner!==owner||!token||token!==plan.token) throw changed();
  return plan;
}
export async function currentReadingPlan(owner,shelf,editionBatches) {
  const plan=await get('settings',planId(owner));
  if (plan?.owner!==owner) return null;
  const view=visiblePlan(plan);
  if (shelf&&editionBatches) {
    const current=new Map(shelf.flatMap(row=>row.sources.map(source=>[source.sourceKey,source])));
    for (const row of view.rows) if (row.state==='decision') {
      const source=current.get(row.sourceKey);
      if (source?.batchId&&editionBatches.get(row.sourceKey)===source.batchId) continue;
      row.state='held';
      row.reason=source?.resolution==='identified'?'Edition saved. Preview again to check the open chapter.':
        'The edition choices have changed. Preview again.';
    }
  }
  return view;
}

export async function previewReadingMatches(account,{includeEarlier=true,lookupMangaK=false}={},recognized) {
  const owner=accountKey(account);
  const automatic=Boolean(recognized);
  const existing=await get('settings',planId(owner,automatic));
  if (automatic&&existing?.task) return visiblePlan(existing);
  if (existing?.task) throw Error('Retry the interrupted save first, or stop it and preview again.');
  const [archive,shelf,[entries,settings,sources,edits]]=await Promise.all([recognized??inspectBrowser(),readReadingShelf(account),
    transaction(['settings','entries'],'readonly',store=>Promise.all([
      includeEarlier?store('entries').all():[],store('settings').get('preferences'),store('settings').prefixed(sourcePrefix(owner)),
      store('settings').prefixed('saved-reading-progress|'+owner+'|'),
    ]))]);
  const rules=privateRulesForAccount(settings,owner);
  const scan={includeEarlier,lookupMangaK:!automatic&&lookupMangaK};
  const rows=await readingCandidates(owner,archive,shelf,{entries,rules,sources,edits,scan,automatic});
  const pending=rows.filter(row=>row.state==='preview');
  while (pending.length) {
    const chunk=nextChunk(pending);
    await checkMatches(account,chunk);
    pending.splice(0,chunk.length);
  }
  const urls=new Set(rows.filter(row=>row.state==='ready').flatMap(row=>row.originals.map(item=>item.url)));
  const plan={id:planId(owner,automatic),owner,token:crypto.randomUUID(),rows,scan,
    archive:automatic?{id:archive.id,capturedAt:archive.capturedAt}:restrictReadingArchive(archive,urls)};
  if (automatic) plan.totalBatches=Object.values(actionStates).reduce((count,state)=>{
    const group=rows.filter(row=>row.state===state);
    while (group.length) { group.splice(0,nextChunk(group).length); count++; }
    return count;
  },0);
  await put('settings',plan);
  return visiblePlan(plan);
}

const positionsByAddress=(prior,current)=>[...new Map([...(prior??[]),...current].map(item=>[item.url,item])).values()];
async function retainSource(plan,row,binding,batchId) {
  const {sourceKey,entryIds,originals,root}=row;
  const id=sourcePrefix(plan.owner)+sourceKey;
  const archiveId=plan.archive.id;
  const observations=(row.capture.source.observations??[]).map(({resumeUrl,resumeChapter})=>({url:resumeUrl,chapter:resumeChapter}));
  await transaction(['settings'],'readwrite',async store=>{
    const table=store('settings');
    const previous=await table.get(id);
    if (previous?.binding?.state==='linked'&&
        (previous.binding.trackingId!==binding.trackingId||previous.binding.mediaId!==binding.mediaId||
         previous.binding.revision>binding.revision)) throw changed();
    const sameBinding=previous?.binding?.trackingId===binding.trackingId&&previous?.binding?.mediaId===binding.mediaId;
    await table.put({...previous,id,archiveId,...(root&&{root}),...(row.sourceEvidence&&{sourceEvidence:row.sourceEvidence}),
      entryIds:[...new Set([...previous?.entryIds??[],...entryIds])],
      observations:positionsByAddress(sameBinding?previous.observations:[],observations),
      originals:positionsByAddress(previous?.originals,originals.map(item=>({...item,archiveId}))),
      binding:{...binding,sourceKey,archiveId,batchId}});
  });
}

const actionStates={save:'ready',decisions:'ambiguous',create:'unmatched',plan:'series'};
const eligible=(row,mode)=>row.state===actionStates[mode];
const pendingPage=outcome=>['tentative','deferred'].includes(outcome.state)&&
  outcome.saved?.workState==='details-under-review'&&
  ['not-searched','no-match','incomplete','authentication-required','retryable','separate'].includes(outcome.resolution);
function enoughEvidence(row,outcome) {
  if (!outcome?.saved||!objectId(outcome.trackingId)||!objectId(outcome.mediaId)) return false;
  if (row.expected?.positionsOnly) return pendingPage(outcome)&&row.expected.mediaId===outcome.mediaId&&
    row.expected.trackingId===outcome.trackingId;
  if (row.expected) return outcome.state==='linked'&&outcome.resolution==='identified'&&
    row.expected.mediaId===outcome.mediaId&&(!row.expected.trackingId||row.expected.trackingId===outcome.trackingId);
  if (outcome.state==='review') return outcome.resolution==='ambiguous'&&outcome.choicesComplete&&outcome.choices?.length>=2;
  return ['series','unmatched','queued'].includes(row.state)&&(pendingPage(outcome)||
    outcome.state==='linked'&&outcome.resolution==='identified'&&outcome.saved.workState==='identified');
}

export async function verifyChunk(account,plan,chunk,receipt,automatic) {
  const requested=chunk.filter((row,index)=>enoughEvidence(row,receipt.outcomes[index])).map(row=>{
    const {sourceKey,trackingId}=receipt.outcomes.find(outcome=>outcome.sourceKey===row.sourceKey);
    return {trackingId,sourceKey};
  });
  const bulk=requested.length?await readInventoryBatch(account,requested):new Map();
  for (const [index,row] of chunk.entries()) {
    const outcome=receipt.outcomes[index];
    if (row.importId && outcome.state==='review' && outcome.ticket && outcome.conflictId===receipt.batchId+':'+row.sourceKey) {
      row.state='decision';row.reason=explain('ambiguous');continue;
    }
    if (!enoughEvidence(row,outcome)) {
      row.state='failed';row.reason=explain(outcome.reason);continue;
    }
    const capture=capturePart(row);
    let binding;
    try {
      binding=await verifyReadingBinding(account,outcome,capture,bulk);
      const actual=bulk.get(row.sourceKey)?.rows?.find(value=>value.sourceKey===row.sourceKey);
      if (!actual||actual.resolution!==outcome.resolution||
          row.expected&&(binding.workState!==(row.expected.positionsOnly?'details-under-review':'identified')||
            binding.sourceRevision<row.expected.sourceRevision)||
          !row.expected&&binding.workState!==outcome.saved.workState||
          row.seriesOnly&&(actual.resumeUrl!==capture.source.resumeUrl||actual.resumeChapter!=null||actual.progress?.resumeChapter!=null)||
          !(capture.source.observations??[]).every(event=>readerPosition(event.resumeUrl,event.resumeChapter,actual))) throw changed();
    } catch (failure) {
      if (failure.status||failure instanceof TypeError||failure.name==='TimeoutError') throw failure;
      row.state='failed';row.reason='Could not verify the saved chapter. Preview again. '+failure.message;
      continue;
    }
    if (!row.seriesOnly&&(row.offset??0)+capture.source.observations.length<row.capture.source.observations.length) {
      row.offset=(row.offset??0)+capture.source.observations.length;
      if (!row.expected) {
        if (!automatic||!pendingPage(outcome)) {
          row.state='decision';row.reason='Choose an edition before saving more positions.';continue;
        }
        // The first batch created an unfinished series. Fetch a fresh
        // position-only preview for this exact owner binding before continuing.
        const {trackingId,mediaId,sourceRevision}=binding;
        row.current={trackingId,mediaId,sourceRevision};
        await checkMatches(account,[row]);
        if (row.state!=='ready'||!row.expected?.positionsOnly) {
          row.state='held';row.reason='Confirm the saved series before adding more chapters.';
        }
        continue;
      }
      row.expected={...row.expected,trackingId:binding.trackingId,sourceRevision:binding.sourceRevision};
      continue;
    }
    await retainSource(plan,row,binding,receipt.batchId);
    row.mediaId=binding.mediaId;
    row.state=row.expected&&!row.expected.positionsOnly?'verified':outcome.state==='review'?'decision':'saved';
    row.reason=row.state==='decision'?explain('ambiguous'):row.state==='verified'?undefined:
      pendingPage(outcome)?lookupMessage(outcome.resolution):
      row.seriesOnly?'Saved to your account without a chapter.':'Saved to your account. Scan again to check closure.';
  }
}

function checkReceipt(receipt,task,chunk) {
  if (!objectId(receipt?.batchId)||task.batchId&&task.batchId!==receipt.batchId||receipt.total!==chunk.length||
      !Array.isArray(receipt.outcomes)||receipt.outcomes.length!==chunk.length||
      chunk.some((row,i)=>receipt.outcomes[i]?.sourceKey!==row.sourceKey)) throw changed();
}

// Each call advances one durable step. The same UUID and immutable captures
// survive a lost response, closed panel, stopped worker or a browser restart.
export async function advanceReadingMatches(account,{token,mode,selection,allowProviders=false},automatic=false) {
  const plan=await activePlan(account,token,automatic);
  if (mode==='stop') {
    delete plan.task;
    plan.token=crypto.randomUUID();
    for (const row of plan.rows) if (Object.values(actionStates).includes(row.state)) {
      row.state='held';row.reason='Save stopped. Preview again to check the current account state.';
    }
    await put('settings',plan);
    return visiblePlan(plan);
  }
  if (!Object.hasOwn(actionStates,mode)||plan.closed||plan.task&&plan.task.mode!==mode) throw changed();
  if (!plan.task&&['create','plan'].includes(mode)&&!selection) throw Error('Select the titles you want to add.');
  if (selection!==undefined) {
    const eligibleKeys=new Set(plan.rows.filter(row=>eligible(row,mode)).map(row=>row.sourceKey));
    if (plan.task||!Array.isArray(selection)||!selection.length||selection.some(key=>!eligibleKeys.has(key))) throw changed();
    const chosen=new Set(selection);
    for (const row of plan.rows) if (mode==='save'&&eligibleKeys.has(row.sourceKey)&&!chosen.has(row.sourceKey)) {
      row.state='skipped';row.reason='Not selected. Preview again to include this chapter.';
    }
  }
  const task=plan.task??={mode,key:crypto.randomUUID(),selection,
    background:automatic&&['create','plan'].includes(mode),
    allowProviders:['create','plan'].includes(mode)&&allowProviders===true};
  const chosen=task.selection&&new Set(task.selection);
  const included=row=>eligible(row,mode)&&(!chosen||chosen.has(row.sourceKey));
  const chunk=nextChunk(plan.rows.filter(included));
  if (!chunk.length) throw changed();
  const captures=chunk.map(capturePart);
  if (!captures.every(capture=>sourceId(capture.sourceKey)&&(mode==='plan'?
      parseSeriesPage(capture.source.resumeUrl)?.recipe.series===capture.source.series&&!capture.progress.resumeChapter&&!capture.source.observations:
      readerPosition(capture.source.resumeUrl,capture.progress.resumeChapter,
      {origin:new URL(capture.source.resumeUrl).origin,pattern:capture.source.chapterPattern,series:capture.source.series})))) throw changed();
  await put('settings',plan);
  const payload={savedWorkRevision:1,allowProviders:task.allowProviders===true,...(task.background&&{queueProviders:true}),captures,...(mode==='save'&&{expected:chunk.map(row=>row.expected)})};
  if (automatic&&plan.totalBatches) {
    payload.batchNumber=(plan.completedBatches??0)+1;
    payload.totalBatches=Math.max(payload.batchNumber,plan.totalBatches);
  }
  const receipt=task.batchId?
    task.background?await readingBatchRequest(account,'/'+task.batchId):
      await readingBatchRequest(account,'/'+task.batchId+'/process',{method:'POST',payload:{}}):
    await readingBatchRequest(account,'',{method:'POST',payload,key:task.key});
  checkReceipt(receipt,task,chunk);
  const previous=task.batchId;
  task.batchId=receipt.batchId;
  await put('settings',plan);
  if (receipt.remaining===0||task.background&&receipt.background&&receipt.counts.queued===0) {
    if (receipt.remaining) {
      (plan.waiting??=[]).push({batchId:receipt.batchId,keys:chunk.map(r=>r.sourceKey)});
      for (const row of chunk) row.state='queued';
      await applyResults(account,plan,chunk,receipt);
    } else await verifyChunk(account,plan,chunk,receipt,automatic);
    plan.completedBatches=(plan.completedBatches??0)+1;
    delete plan.task;
    if (plan.rows.some(included)) plan.task={mode,key:crypto.randomUUID(),selection:task.selection,allowProviders:task.allowProviders,background:task.background};
  } else if (task.background) {
    task.retryAt=Date.now()+1200;
  } else if (previous&&(receipt.remaining===task.remaining||receipt.state==='processing'||receipt.retryAt)) {
    throw Error('The Website is still processing this batch. Retry verification in a moment.');
  } else task.remaining=receipt.remaining;
  await put('settings',plan);
  return visiblePlan(plan);
}

async function applyResults(account,plan,chunk,receipt) {
  const rows=[],outcomes=[];
  for (const [index,row] of chunk.entries()) {
    const outcome=receipt.outcomes[index];
    if (row.state!=='queued'||['queued','deferred'].includes(outcome.state)) continue;
    rows.push(row);
    outcomes.push(outcome);
  }
  if (rows.length) await verifyChunk(account,plan,rows,{...receipt,outcomes},true);
}

async function readPendingBatch(account,plan) {
  const job=plan.waiting.shift();
  const chunk=job.keys.map(key=>plan.rows.find(row=>row.sourceKey===key));
  const receipt=await readingBatchRequest(account,'/'+job.batchId);
  checkReceipt(receipt,job,chunk);
  await applyResults(account,plan,chunk,receipt);
  if (receipt.remaining) {
    job.retryAt=Date.parse(receipt.retryAt)||Date.now()+2500;
    plan.waiting.push(job);
  }
  plan.waiting.sort((a,b)=>(a.retryAt??0)-(b.retryAt??0));
  await put('settings',plan);
  return {...visiblePlan(plan),retryAt:plan.waiting[0]?.retryAt};
}

// Automatic ingestion has its own journal. It cannot replace a manual
// selection, generate a cleanup token, or include old local captures.
// Finish a 1.0.20 request using its original key and payload on upgrade.
export async function legacyReadingStep(account,archive) {
  const owner=accountKey(account);
  const prior=await get('settings',planId(owner,true));
  const pending=prior?.task||prior?.waiting?.length;
  if (!pending) return;
  const resumed=prior.archive.id!==archive.id;
  let view=visiblePlan(prior);
  const next=()=>view.task??Object.keys(actionStates).find(mode=>view.rows.some(row=>eligible(row,mode)));
  const mode=next();
  if (mode) {
    const selection=view.task?undefined:view.rows.filter(row=>eligible(row,mode)).map(row=>row.sourceKey);
    view=await advanceReadingMatches(account,{token:view.token,mode,selection},true);
  } else if (view.waiting) view=await readPendingBatch(account,prior);
  const remaining=view.rows.filter(row=>row.state==='queued').length;
  return {complete:!resumed&&!next()&&!view.waiting,retryAt:view.retryAt,
    batches:{sent:view.completedBatches,total:view.totalBatches,remaining},
    decisions:view.rows.filter(row=>row.state==='decision').map(row=>row.sourceKey),
    issues:view.rows.filter(row=>['failed','held'].includes(row.state))
      .map(({title,reason,url})=>({title,reason,url,kind:'reading'}))};
}

const cleanupContext=account=>({owner:accountKey(account),
  evidence:(tabs,_action,archiveId)=>verifiedReadingCleanup(account,tabs,archiveId)});
export async function previewVerifiedReading(account,token) {
  const plan=await activePlan(account,token);
  if (plan.task||plan.closed) throw changed();
  const urls=new Set(plan.rows.filter(row=>row.state==='verified').flatMap(row=>row.originals.map(item=>item.url)));
  const archive=restrictReadingArchive(plan.archive,urls);
  if (!archive.tabs.length) throw Error('No verified open chapters in this preview.');
  await saveReadingRecovery(archive,plan.owner);
  const preview=await cleanupPreview(archive.id,{action:'saved-reading'},cleanupContext(account));
  plan.closeToken=preview.token;
  await put('settings',plan);
  return preview;
}
export async function closeVerifiedReading(account,{token,closeToken,selectedTabs}) {
  const plan=await activePlan(account,token);
  if (!Array.isArray(selectedTabs)||!selectedTabs.length||!closeToken||
      plan.closeToken!==closeToken||plan.task||plan.closed) throw changed();
  const receipt=await closePreview(closeToken,'saved-reading',cleanupContext(account),[],selectedTabs);
  if (receipt.archiveId!==plan.archive.id) throw changed();
  const closed=receipt.tabs.filter(row=>row.state==='closed').length;
  const skipped=receipt.tabs.filter(row=>row.state!=='closed').map(row=>({title:row.url,reason:row.reason}));
  if (closed) plan.closed={count:closed,skipped};
  delete plan.closeToken;
  await put('settings',plan);
  return {closed,skipped};
}
