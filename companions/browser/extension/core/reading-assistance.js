// Called only after ordinary matching has produced an owner-visible shortlist.
// Personal decisions are never inputs to discovery, catalog search or blind runs.
import {visibleToAccount} from './account-scope.js';
import {get,put,transaction} from './db.js';
import {privateLink} from './private-links.js';
import {mangaKPage} from './mangak-migration.js';
import {readerPosition} from './reader-position.js';
import {compatibleSerialComic,readingLookupKey} from './reading-lookup.js';

const hosts={
  KITSU:['kitsu.io'],MANGAUPDATES:['mangaupdates.com','www.mangaupdates.com','api.mangaupdates.com'],
  MANGABAKA:['mangabaka.org'],ANILIST:['anilist.co'],
};
const objectId=value=>typeof value==='string'&&/^[a-f0-9]{24}$/i.test(value);
const sourceId=value=>typeof value==='string'&&/^[a-f0-9]{64}$/i.test(value);
const strings=values=>[...new Set((values??[]).filter(item=>typeof item==='string'&&item.trim()).map(item=>item.trim()))];
const names=list=>strings((list??[]).map(row=>row?.name??row?.title??row));
const common=(left,right)=>left.some(item=>right.includes(item));
const keys=values=>strings(values.map(readingLookupKey));
const providerRef=row=>Object.hasOwn(hosts,row?.provider)&&typeof row.externalId==='string'&&/^[1-9]\d{0,17}$/.test(row.externalId)
  ?row.provider+':'+row.externalId:null;
const providerRefs=values=>strings((values??[]).map(providerRef).filter(Boolean));
const creatorNames=list=>names((list??[]).filter(row=>!row?.role||/author|story|writer|script/i.test(row.role)));
const publishers=list=>names((list??[]).filter(row=>/publisher|publication/i.test(row?.role)));
const decisionId=(owner,sourceKey)=>'edition-choice|'+owner+'|'+sourceKey;

function checkScope(owner,sourceKey) {
  if (!owner||!sourceId(sourceKey)) throw new Error('Refresh this reading review for the current account.');
}

export async function deferReadingChoice(owner,sourceKey,deferred=true) {
  checkScope(owner,sourceKey);
  const id=decisionId(owner,sourceKey);
  await transaction(['settings'],'readwrite',async store=>{
    const table=store('settings');
    await table.put({...await table.get(id),id,deferred:Boolean(deferred)});
  });
}

export async function deferredSources(owner) {
  const prefix='edition-choice|'+owner+'|';
  const decisions=await transaction(['settings'],'readonly',store=>store('settings').prefixed(prefix));
  return new Set(decisions.filter(item=>item.deferred).map(item=>item.id.slice(prefix.length)));
}

export async function rememberReadingChoice(owner,sourceKey,binding,saved) {
  checkScope(owner,sourceKey);
  if (binding?.state!=='linked'||binding.workState!=='identified'||!objectId(binding.mediaId)||
      saved?.sourceKey!==sourceKey||saved.mediaId!==binding.mediaId||saved.trackingId!==binding.trackingId) return false;
  await put('settings',{id:decisionId(owner,sourceKey),mediaId:binding.mediaId,
    refs:providerRefs(saved.providerRefs),approvedAt:new Date().toISOString()});
  return true;
}

export async function personalEvidence(owner,sourceKey) {
  checkScope(owner,sourceKey);
  const [decision,source]=await Promise.all([get('settings',decisionId(owner,sourceKey)),
    get('settings','reading-batch|'+owner+'|source|'+sourceKey)]);
  const records=await transaction(['entries'],'readonly',store=>Promise.all(
    (source?.entryIds??[]).map(id=>store('entries').get(id))));
  const entries=records.filter(row=>row?.kind==='reading'&&visibleToAccount(row,owner));
  return {decision,aliases:strings(entries.flatMap(entry=>[entry.title,...entry.aliases??[]])),
    refs:providerRefs(entries.flatMap(row=>row.identities??[]).flatMap(id=>{
      const match=/^catalog:([A-Z]+):[A-Z]+:(\d+)$/.exec(id);
      return match?[{provider:match[1],externalId:match[2]}]:[];
    }))};
}

export function reviewEvidence(capture,connectorChoices=[]) {
  const {title,medium,creators=[],aliases=[],source,progress}=capture;
  const connectors=connectorChoices.map(({choiceId,identity})=>{
    const refs=providerRefs(identity?.externalRefs);
    const details=identity?.publication?.editionDetails??{};
    const origins=refs.flatMap(ref=>hosts[ref.split(':')[0]]);
    const urls=strings(identity?.publication?.references?.map(row=>row.url)).filter(value=>{
      const url=privateLink(value);
      return url?.protocol==='https:'&&!url.search&&!url.hash&&origins.includes(url.hostname);
    });
    return {choiceId,refs,urls,aliases:names(identity?.aliases),creators:details.creatorCredits??[],
      publishers:names(details.publishers)};
  });
  const url=privateLink(source?.resumeUrl);
  const landing=privateLink(source?.seriesUrl);
  const page=mangaKPage(url);
  const seriesOnly=Boolean(page&&!page.chapter&&page.series===source?.series&&!progress?.resumeChapter);
  const seriesUrl=seriesOnly?url.href:url&&landing&&url.origin===landing.origin&&url.href!==landing.href?landing.href:null;
  return {title,medium,creators,aliases:names(aliases),chapter:progress?.resumeChapter,connectors,
    ...(url&&readerPosition(source.resumeUrl,progress?.resumeChapter,
      {origin:url.origin,series:source.series,pattern:source.chapterPattern})&&{url:source.resumeUrl}),
    ...(seriesUrl&&{seriesUrl}),...(seriesOnly&&{seriesOnly:true}),series:source?.series};
}

export function compareEditions(row,original,personal={}) {
  const {decision}=personal;
  const sourceNames=keys([original.title,...original.aliases??[],...personal.aliases??[]]);
  const authors=keys(creatorNames(original.creators)),imprints=keys(publishers(original.creators));
  const complete=!row.saved||row.choicesComplete===true&&row.choices?.length>=2&&
    row.choices.every(choice=>Boolean(choice.choiceId))&&
    new Set(row.choices.map(choice=>choice.choiceId)).size===row.choices.length&&
    (row.candidateCount===undefined||row.candidateCount===row.choices.length)&&!row.candidateCountLowerBound;
  const choices=(row.choices??[]).map((choice,index)=>{
    const evidence=choice.evidence??choice;
    const external=original.connectors?.find(link=>link.choiceId===choice.choiceId);
    const aliases=strings([...names(evidence.aliases),...external?.aliases??[]]);
    const credits=[...evidence.creators??[],...external?.creators??[]];
    const creator=creatorNames(credits),publisher=strings([...publishers(credits),...external?.publishers??[]]);
    const authorNames=keys(creator),publisherNames=keys(publisher);
    const refs=external?.refs??[],mediaId=objectId(choice.mediaId)?choice.mediaId:null;
    const reasons=[],conflicts=[];
    const previous=decision&&((mediaId&&decision.mediaId===mediaId)||common(refs,decision.refs??[]));
    const sameProvider=common(refs,personal.refs??[]);
    const known=[...personal.refs??[],...decision?.refs??[]];
    const mismatch=refs.some(ref=>known.some(other=>ref.split(':')[0]===other.split(':')[0]&&ref!==other));
    const title=sourceNames.includes(readingLookupKey(evidence.title)),alias=common(sourceNames,keys(aliases));
    const author=common(authors,authorNames),imprint=common(imprints,publisherNames);
    const validKind=compatibleSerialComic({...evidence,kind:evidence.kind??evidence.medium},original.medium);
    if (previous) reasons.push('Previously approved on this profile');
    if (sameProvider) reasons.push('Same provider ID');
    if (title||alias) reasons.push(title?'Matching name':'Matching alias');
    if (author) reasons.push('Matching author');
    if (imprint) reasons.push('Matching publisher');
    if (mismatch) conflicts.push('Different ID from the same provider');
    if (!validKind) conflicts.push('Check the medium or format');
    if (authors.length&&authorNames.length&&!author) conflicts.push('Different author credits');
    if (imprints.length&&publisherNames.length&&!imprint) conflicts.push('Different publisher');
    if (decision?.mediaId&&mediaId&&mediaId!==decision.mediaId) conflicts.push('A different edition was previously approved');
    const strong=Boolean((mediaId||refs.length)&&!conflicts.length&&(previous||sameProvider||(title||alias)&&author&&imprint));
    const providerPage=privateLink(choice.pageUrl??evidence.pageUrl);
    const published=providerPage?.protocol==='https:'&&Object.values(hosts).flat().includes(providerPage.hostname);
    const urls=strings([...(external?.urls??[]),published?providerPage.href:null]);
    return {index,choiceId:choice.choiceId,mediaId,refs,urls,title:evidence.title,
      ...(mediaId&&objectId(choice.existingTrackingId)&&{existingTrackingId:choice.existingTrackingId}),
      kind:evidence.kind??evidence.medium,format:evidence.format,creator,publisher,aliases,summary:evidence.synopsis,
      reasons,conflicts,strong};
  });
  const supported=choices.filter(item=>item.strong);
  const suggestion=complete&&row.saved&&row.state==='review'&&supported.length===1&&!decision?.deferred&&
    Object.values(readingChoiceRevisions(row)).every(value=>Number.isSafeInteger(value)&&value>=0)&&
    !['duplicate-tracking','mixed-source'].includes(row.reason)?supported[0].choiceId:null;
  return {choices,complete,suggestion,deferred:Boolean(decision?.deferred)};
}

export function readingChoiceRevisions(row) {
  return row.saved&&{mediaRevision:row.saved.mediaRevision,trackingRevision:row.saved.trackingRevision,
    baseEvidenceRevision:row.evidenceRevision};
}

export function manualEdition(value,choices,origin) {
  const input=String(value??'').trim();
  const url=privateLink(input);
  const matches=choices.filter(choice=>{
    if (choice.mediaId&&(input===choice.mediaId||input===origin+'/reading/'+choice.mediaId)) return true;
    if (choice.refs.some(ref=>ref===input.toUpperCase()||ref.split(':')[1]===input)) return true;
    return Boolean(url&&choice.urls.some(link=>new URL(link).href===url.href));
  });
  if (matches.length!==1) throw new Error(matches.length?'Several editions use this ID. Include the provider name.':
    'No verified candidate matches that ID or URL. Keep this entry private and check the Website.');
  return matches[0];
}
