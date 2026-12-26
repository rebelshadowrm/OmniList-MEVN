import {compatibleSerialComic,readingLookupKey} from './reading-lookup.js';

export function publisherReference(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return null;
  const [queryKey,provider] = url.hostname === 'www.webtoons.com' && /\/list\/?$/u.test(url.pathname) ?
    ['title_no','WEBTOON'] : ['comic.naver.com','m.comic.naver.com'].includes(url.hostname) &&
    /^\/webtoon\/list(?:\.nhn)?\/?$/u.test(url.pathname) ? ['titleId','NAVER'] : [];
  if (!queryKey) return null;
  const values = url.searchParams.getAll(queryKey);
  return values.length === 1 && /^[1-9]\d{0,11}$/u.test(values[0]) ? provider+'|'+values[0] : null;
}

export function originalPublisherScopes(summary = '') {
  const lines = summary.split(/\r?\n/u);
  let inOriginal = false;
  const groups = new Map();
  for (const line of lines) {
    const heading = /^\s*\*\*([^*]+)\*\*/u.exec(line);
    if (heading) inOriginal = /^original (?:webtoon|comic|manga)\s*:/iu.test(heading[1]);
    if (!inOriginal) continue;
    const scope = /^(?:\s*(?:S|Season\s*)(\d+)(?:[-–]\d+)?\s*:)/iu.exec(line)?.[1] ?? 'whole';
    const links = line.match(/https?:\/\/[^\s<>()\]]+/gu) ?? [];
    for (const ref of links.map(publisherReference).filter(Boolean)) {
      if (!groups.has(scope)) groups.set(scope,new Set());
      groups.get(scope).add(ref);
    }
  }
  return groups;
}

const names = item => new Set([item.title,...(item.aliases ?? [])].map(value => readingLookupKey(value?.title ?? value)).filter(Boolean));
const credit = values => new Set((values ?? []).filter(value=>typeof value==='string')
  .flatMap(value=>[value,value.replace(/\([^()]*\)/gu,'').trim().split(/[ ,]+/u).reverse().join(' ')])
  .map(value=>readingLookupKey(value).replaceAll(' ','')).filter(key=>key.length>=3));
const intersects = (a,b) => [...a].some(value=>b.has(value));
const ref = item => item.provider+'|'+item.externalId;
const nativeScript = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const scopeLabel = /\b(?:season|part|volume) \d+\b|\b(?:remake|prequel|sequel|anthology|side story|spin off|pilot)\b/u;
const pairingHeading = /^\s*[\p{L}][\p{L} -]{1,30}\s*\/\s*[\p{L}][\p{L} -]{1,30}\s*\r?\n/u;

export function mixedReadingSource(source) {
  return pairingHeading.test(source.summary ?? '') && (source.formats??[])
    .some(format=>['doujinshi','doujin'].includes(readingLookupKey(format?.slug ?? format?.name ?? format)));
}

const sourceRef = item => typeof item==='string' ? item : item?.provider && item?.externalId ?
  item.provider+'|'+item.externalId : null;
function chapterFloor(captures) {
  return Math.max(0,...captures.map(item=>{
    const literal=item.displayChapter ?? (!item.episodeId ? item.chapter : null);
    const match=/^(?:ch(?:apter)?[- ]?)?(\d+(?:\.\d+)?)$/iu.exec(literal ?? '');
    return match ? Number(match[1]) : 0;
  }));
}

function compareEdition(source,item,sourceNames,captures) {
  const itemNames=names(item), primary=readingLookupKey(source.title), candidateTitle=readingLookupKey(item.title);
  const native=readingLookupKey(item.nativeTitle);
  const shared=[...sourceNames].filter(name=>itemNames.has(name));
  const main=itemNames.has(primary), exactDisplay=primary===candidateTitle;
  const alternateScript=shared.some(name=>name!==primary&&nativeScript.test(name)&&name.length>=3);
  const sameNative=Boolean(native&&native!==primary&&sourceNames.has(native));
  const author=intersects(credit(source.authors),credit(item.authors));
  const artist=intersects(credit(source.artists),credit(item.artists));
  const untyped=intersects(credit([...(source.authors??[]),...(source.artists??[])]),credit(item.creators));
  const subtitleScope=Boolean(scopeLabel.test(primary)!==scopeLabel.test(candidateTitle))&&!main;
  const comparableTotal=item.chapterCountBasis==='publisher-series-total' && item.completed===true;
  const chapterConflict=Boolean(comparableTotal && item.chapterCount>0 && chapterFloor(captures)>item.chapterCount);
  const supported=main&&(author||artist||untyped)&&(sameNative||alternateScript||author&&artist);
  return {shared,main,exactDisplay,author,artist,untyped,sameNative,alternateScript,subtitleScope,chapterConflict,supported,
    strength:Number(exactDisplay)*2+Number(main)*3+Number(sameNative)*4+Number(alternateScript)*2+
      Number(author)*3+Number(artist)*3+Number(untyped)*2};
}

// Same canonical identity is proven by the Website resolver returning its
// stable media ID. Catalog cross-references alone never collapse two pages.
export function websiteEdition(item) {
  const details=item.publication?.editionDetails ?? {};
  const official=(item.publication?.officialSources ?? []).map(link=>publisherReference(link.url));
  return {...item,provider:'OMNILIST',externalId:item.id,authors:details.authors,artists:details.artists,creators:details.creators,
    nativeTitle:details.nativeTitle,publisherRefs:[...(item.externalRefs ?? []).map(sourceRef),...official].filter(Boolean),
    chapterCount:details.chapterCount,chapterCountBasis:details.chapterCountBasis,completed:item.publication?.status==='completed'};
}

// The caller supplies observed source evidence and verified-format provider rows.
// Use edition evidence to resolve multiple compatible title matches.
export function decideReadingEdition({source, candidates, captures, accountState, providerState}) {
  const sourceNames = names(source);
  const sourceAuthors = credit(source.authors), sourceArtists = credit(source.artists);
  const scopes = originalPublisherScopes(source.summary);
  const combined = scopes.size > 1;
  const feedProgress = captures.some(item => item.chapter || item.episodeId || item.displayChapter);
  const hasAccountProgress = accountState?.completedChapter != null || accountState?.resumeChapter != null ||
    (accountState?.progress ?? 0)>0 || (accountState?.status && accountState.status!=='planning');
  const originals = scopes.get(combined?'1':'whole') ?? new Set();
  const publisherRefs = new Set([...scopes.values()].flatMap(group=>[...group]));
  const possible = new Map();
  for (const item of candidates) {
    if (!item.externalId || !item.provider || !compatibleSerialComic(item,source.kind)) continue;
    const references = new Set([ref(item),...(item.publisherRefs ?? [])]);
    const publisher = intersects(references,publisherRefs);
    if (!intersects(sourceNames,names(item)) && !publisher) continue;
    const corroborated = intersects(sourceAuthors,credit(item.authors)) || intersects(sourceArtists,credit(item.artists));
    const original = intersects(references,originals);
    if (!possible.has(ref(item))) possible.set(ref(item),{item,publisher,original,corroborated,
      ...compareEdition(source,item,sourceNames,captures)});
  }
  const entries = [...possible.values()];
  const proven = entries.filter(row=>row.publisher&&row.original&&row.corroborated&&intersects(sourceNames,names(row.item)));
  const choice = rows => rows.map(row=>ref(row.item));
  if (entries.length && mixedReadingSource(source)) {
    return {state:'unresolved',reason:'mixed-derivative-source'};
  }
  if (entries.length===1 && providerState==='checked' && !combined) {
    return {state:'verified',reason:'single-compatible-title',reference:ref(entries[0].item)};
  }
  if (combined && (feedProgress || hasAccountProgress || accountState?.state !== 'known')) {
    const scoped = entries.filter(row=>row.publisher);
    return {state:scoped.length>=2&&scoped.length<=4?'review':'unresolved',
      reason:'combined-source-progress-or-status-unresolved',choices:scoped.length<=4?choice(scoped):[]};
  }
  if (proven.length === 1 && (combined || entries.filter(row=>row.publisher).length===1)) {
    return {state:'verified',reason:combined?'unstarted-combined-source-original':'source-publisher-id-and-credit',
      reference:ref(proven[0].item)};
  }
  if (!combined && providerState==='checked' && entries.length>1) {
    const eligible=entries.filter(row=>!row.chapterConflict&&!row.subtitleScope);
    const supported=eligible.filter(row=>row.supported);
    if (supported.length===1) {
      const [winner]=supported;
      const rivals=eligible.filter(row=>row!==winner&&(row.publisher||row.exactDisplay||
        row.main&&(row.sameNative||row.alternateScript||row.author||row.artist||row.untyped)));
      if (!rivals.length && !entries.some(row=>row.chapterConflict&&row.main&&(row.author||row.artist))) {
        return {state:'verified',reason:'title-alias-and-creator-agree',reference:ref(winner.item)};
      }
    }
    const credible=eligible.filter(row=>row.main || row.publisher || row.sameNative || row.author || row.artist);
    const rankedChoices=(credible.length>=2?credible:eligible).sort((a,b)=>b.strength-a.strength);
    if (rankedChoices.length>=2 && rankedChoices.length<=4) {
      return {state:'review',reason:'compatible-editions-need-source-proof',choices:choice(rankedChoices)};
    }
    if (entries.length) {
      return {state:'unresolved',reason:rankedChoices.length>4?'too-many-unresolved-editions':
        entries.some(row=>row.chapterConflict)?'chapter-scope-disagrees':'insufficient-edition-evidence',
      choices:rankedChoices.length===1?choice(rankedChoices):[]};
    }
  }
  if (providerState==='not-tested' && !entries.length) return {state:'not-tested',choices:[]};
  if (!entries.length) return {state:'miss',choices:[]};
  if (entries.length>=2 && entries.length<=4) return {state:'review',reason:'multiple-compatible-candidates',choices:choice(entries)};
  return {state:'unresolved',reason:entries.length>4?'too-many-unresolved-editions':'one-unverified-candidate',
    choices:entries.length===1?choice(entries):[]};
}
