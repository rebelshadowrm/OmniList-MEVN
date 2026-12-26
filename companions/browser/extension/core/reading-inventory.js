import {get} from './db.js';
import {digest,webUrl} from './archive.js';
import {describe} from './adapters.js';
import {accountKey,privateRulesForAccount,visibleToAccount} from './account-scope.js';
import {matchReadingSource,previewReadingInventory,saveReadingInventory,supportsReadingEnrichment} from './account.js';
import {compatibleSerialComic,readingLookupKey,readingLookupTerms} from './reading-lookup.js';
import {mixedReadingSource,originalPublisherScopes} from './reading-edition.js';
import {checkPrivateAliases,loadPrivateAliasCache,privateAliasCache,privateAliasSources} from './private-aliases.js';
import {hasReaderGrant} from './reader-access.js';
import {safeChapter} from './private-chapters.js';
import {readerEntry} from './reader-library.js';

const reviews = new Map();

async function draft(account,id) {
  const owner = accountKey(account);
  const [entry,settings,pending] = await Promise.all([get('entries',id).then(readerEntry),get('settings','preferences'),get('outbox',id)]);
  if (!entry || !visibleToAccount(entry,owner) || entry.kind !== 'reading' || entry.account?.trackingId || pending) {
    throw new Error('Choose an unlinked reading title from this library.');
  }
  const rules = privateRulesForAccount(settings,owner);
  const progress = entry.progress ?? {};
  const references = entry.references ?? [];
  const chosen = [progress.resumeUrl,entry.resumeCandidate?.url,...references.map(ref => ref.url)].find(value =>
    webUrl(value)?.protocol === 'https:' && references.some(ref => ref.url === value));
  const url = webUrl(chosen);
  const identify = value => describe(value,null,rules,{allowAliases:false});
  const source = url && identify(url.href);
  if (!source?.key.startsWith('reading:') || !entry.identities?.includes(source.key) || url.port) {
    throw new Error('Capture a reader URL that matches this title before saving.');
  }
  const compatible = [...new Set([chosen,...references.map(ref => ref.url)])].flatMap(value => {
    const candidate = webUrl(value);
    if (candidate?.origin !== url.origin) return [];
    const found = identify(candidate.href);
    if (found?.key !== source.key || found.chapter && !safeChapter(found.chapter)) return [];
    return [{url:value,chapter:found.chapter ?? null,
      ...(found.sourceEpisodeId && {episodeId:found.sourceEpisodeId}),...(found.displayChapter && {displayChapter:found.displayChapter}),
      availability:'unchecked'}];
  }).slice(0,40);
  if (!compatible.length) throw new Error('No compatible reader capture is available.');
  const resumeChapter = compatible[0].displayChapter ?? (compatible[0].episodeId ? null : compatible[0].chapter);
  const current = safeChapter(progress.current) ? progress.current : null;
  const completed = safeChapter(progress.completed) ? progress.completed : null;
  const rating = Number.isFinite(entry.rating) && entry.rating >= 0 && entry.rating <= 10 ? entry.rating : null;
  const status = ['planning','reading','completed','paused','dropped','on-hold','repeating'].includes(entry.personalStatus) ? entry.personalStatus : 'planning';
  const row={sourceKey:await digest([url.origin,source.key]),title:entry.title,origin:url.origin,
    series:source.sourceSeriesId ?? source.key,...(source.rule?.path && {pattern:source.rule.path}),
    observations:compatible,...(resumeChapter && {resumeChapter}),
    personal:{status,...(rating !== null && {rating}),...(completed && {completedChapter:completed}),...(current && {resumeChapter:current})}};
  return {row,entry,settings};
}

const catalogEdition = item => !item.provisional && /^[a-f0-9]{24}$/iu.test(item.id) && compatibleSerialComic(item);

async function inventoryEdition(account,{row,entry,settings}) {
  try {
    const exact=await matchReadingSource(entry,account);
    const exactMatches=(exact.matches??[]).filter(catalogEdition);
    if (exact.outcome==='exact' && exactMatches.length===1) {
      return {state:'verified',reason:'exact-catalog-reference',selected:exactMatches[0]};
    }
    if (exact.outcome==='conflict' && exactMatches.length>1) return exactMatches.length<=4 ?
      {state:'review',reason:'conflicting-exact-references',choices:exactMatches} :
      {state:'unresolved',reason:'too-many-unresolved-editions'};

    const owner=accountKey(account), sources=privateAliasSources(entry,settings,owner);
    const page=sources.length===1 ? sources[0] : null;
    let observed=null;
    if (page && await hasReaderGrant(page.origin)) {
      await loadPrivateAliasCache();
      observed=privateAliasCache(owner,page,entry.title);
    }
    const lookup=async (evidence,allowProviders=false)=>{
      const metadata=evidence?.metadata;
      const title=metadata?.title??entry.title;
      const aliases=evidence?.aliases??[];
      const qualified=aliases.find(alias=>readingLookupKey(alias)===readingLookupKey(title)+' the comic');
      const [publicTitle,...publicAliases]=readingLookupTerms(title,qualified?[qualified,...aliases]:aliases);
      if (!publicTitle) return {state:'miss'};
      const creators=[...(metadata?.authors??[]),...(metadata?.artists??[])].filter(name=>readingLookupTerms(name).length).slice(0,8);
      const combined=originalPublisherScopes(metadata?.summary).size>1;
      const mixedScope=mixedReadingSource(metadata??{}) || combined &&
        (row.personal.status!=='planning'||row.observations.some(item=>item.chapter||item.displayChapter||item.episodeId));
      return previewReadingInventory(account,{sourceKey:row.sourceKey,title:publicTitle,aliases:publicAliases,
        ...(metadata?.kind&&{kind:metadata.kind}),creators,mixedScope,allowProviders:allowProviders&&Boolean(metadata)});
    };
    let verdict=await lookup(observed);
    if (['miss','review'].includes(verdict.state)&&page&&!observed) {
      observed=await checkPrivateAliases(page,entry.title,owner);
      if (observed.metadata||observed.aliases.length) verdict=await lookup(observed,verdict.state==='miss');
    } else if (verdict.state==='miss' && observed?.metadata) verdict=await lookup(observed,true);
    if (verdict.state==='single') return {state:'verified',selected:verdict.match,resolution:verdict.resolution};
    return {state:verdict.state==='review'?'review':'unresolved',reason:verdict.reason,choices:verdict.choices};
  } catch {
    return {state:'unresolved',reason:'lookup-unavailable'};
  }
}

export async function prepareInventorySave(account,id) {
  if (!await supportsReadingEnrichment(account)) throw new Error('This local OmniList connection cannot save reading recovery.');
  const capture = await draft(account,id), {row}=capture;
  const match=await inventoryEdition(account,capture);
  for (const [key,review] of reviews) if (review.expires <= Date.now()) reviews.delete(key);
  if (reviews.size >= 24) reviews.delete(reviews.keys().next().value);
  const key = crypto.randomUUID();
  reviews.set(key,{owner:accountKey(account),id,hash:await digest(row),resolution:match.resolution,mediaId:match.resolution?undefined:match.selected?.id,expires:Date.now()+5*60_000});
  return {key,title:row.title,urls:row.observations.map(item=>item.url),chapter:row.resumeChapter ?? null,personal:row.personal,
    match:{state:match.state,reason:match.reason,...(match.selected&&{title:match.selected.title,...(match.selected.provider&&{provider:match.selected.provider})}),
      choices:(match.choices??[]).map(item=>({title:item.title,kind:item.kind}))}};
}

export async function confirmInventorySave(account,id,key) {
  const review = reviews.get(key);
  if (!review || review.owner !== accountKey(account) || review.id !== id || review.expires <= Date.now()) throw new Error('Review the save again.');
  const capture=await draft(account,id),{row}=capture;
  if (await digest(row) !== review.hash) throw new Error('The reading capture changed. Review it again.');
  if(review.mediaId) {
    const match=await inventoryEdition(account,capture);
    if(match.selected?.id!==review.mediaId)throw new Error('The catalog evidence changed. Review the save again.');
    row.mediaId=review.mediaId;
  }
  if (review.resolution) row.resolution=review.resolution;
  const result = await saveReadingInventory(account,row,key);
  reviews.delete(key);
  if (!result?.results?.[0]?.id) throw new Error('OmniList did not confirm the private save.');
  return result.results[0];
}
