export function readingLookupKey(title) {
  return String(title ?? '').normalize('NFKD').replace(/(\p{Script=Latin})\p{M}+/gu,'$1').normalize('NFC')
    .toLowerCase().replace(/(?<=\p{Script=Latin})['’‘](?=\p{Script=Latin})/gu,'')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu,' ').trim();
}

export function publicReadingText(value,limit=500) {
  if (typeof value!=='string' || value.length>limit || !/[\p{L}\p{N}]/u.test(value) || /^\s*\//u.test(value) ||
      /[\p{Cc}\p{Cf}<>\\]|:\/\/|\b(?:https?|ftp|file):|www\.|(?:[a-z0-9-]+\.)+[a-z]{2,24}[/#?]|\b(?:token|password|cookie)\s*=/iu.test(value)) return null;
  return value.trim();
}

export function readingLookupTerms(title,aliases = []) {
  const terms = new Map();
  for (const input of [title,...aliases]) {
    const value=publicReadingText(input,180);
    if (!value) continue;
    const key = readingLookupKey(value);
    if (key && !terms.has(key)) terms.set(key,value.trim());
  }
  return [...terms.values()].slice(0,5);
}

const visualKinds = new Set(['MANGA','MANHWA','MANHUA','WEBCOMIC']);
export function compatibleSerialComic(item, sourceKind) {
  if (!item || !visualKinds.has(item.kind)) return false;
  if (visualKinds.has(sourceKind) && sourceKind !== 'WEBCOMIC' && item.kind !== 'WEBCOMIC' && item.kind !== sourceKind) return false;
  const labels = [item.format,item.subtype,item.publication?.format,...(item.classifications ?? [])];
  return item.oneShot !== true && item.publication?.oneShot !== true &&
    !labels.some(value => ['one shot','oneshot','novel','light novel','web novel','anime'].includes(readingLookupKey(value)));
}

export function serialCatalogMatches(result) {
  const matches = (result.matches ?? []).filter(item => compatibleSerialComic(item));
  const outcome = matches.length > 1 ? result.outcome : matches.length === 1 ?
    (result.outcome === 'exact' ? 'exact' : 'candidates') : result.truncated ? 'partial' : 'unmatched';
  return {...result,matches,outcome};
}

function compatible(item,term) {
  return [item.title,...(item.aliases ?? []).map(alias => alias.title ?? alias)]
    .some(title => readingLookupKey(title) === readingLookupKey(term));
}

// Search the account and the OmniList catalog before consulting an explicitly
// enabled connector. Alternate titles are a fallback for an unusable main hit.
export async function reviewReadingLookup({title,aliases,sourceKind,lookupRetained,lookupPrimary,lookupLocal,lookupFallback}) {
  const supplied = readingLookupTerms(title,aliases);
  const base = readingLookupKey(supplied[0]);
  // A declared adaptation title is more specific than the shared source title.
  const comic = supplied.slice(1).find(term=>readingLookupKey(term)===base+' the comic');
  const terms = comic ? [comic,...supplied.filter(term=>term!==comic)] : supplied;
  const stages = [];
  const incomplete = new Set(['partial','unavailable','access_failed','rate_limited','blocked','cooldown']);
  const matches = new Map();
  let partial = false;
  function collect(stage,response,term) {
    const count = new Set();
    const state = response.truncated ? 'partial' : response.outcome ?? response.state;
    for (const item of response.matches ?? response.candidates ?? []) {
      const key = item.id ?? (item.provider && item.externalId && item.provider+'|'+item.externalId);
      if (!key || item.provisional || !compatibleSerialComic(item,sourceKind) || (term && !compatible(item,term)) || (term && comic && !compatible(item,comic))) continue;
      count.add(key);
      if (!matches.has(key)) matches.set(key,item);
    }
    partial ||= incomplete.has(state);
    stages.push({stage,state:incomplete.has(state) || state === 'not_attempted' ? state : count.size ? 'candidates' : 'unmatched',count:count.size});
    return state;
  }
  const result = () => ({
    state:partial ? 'partial' : matches.size > 1 ? 'review' : matches.size ? 'candidate' : 'unmatched',
    matches:[...matches.values()],stages,
  });
  if (lookupRetained) {
    const state=collect('retained',await lookupRetained());
    if (state === 'exact' && matches.size === 1) return result();
  }
  if (lookupLocal && terms.length) {
    collect('local',await lookupLocal(terms[0]),terms[0]);
    if (matches.size || partial) return result();
    for (const term of terms.slice(1)) collect('local',await lookupLocal(term),term);
    if (matches.size || partial) return result();
  }
  for (const [stage,lookup] of [['primary',lookupPrimary],['fallback',lookupFallback]]) {
    if (!lookup || !terms.length) continue;
    const state = collect(stage,await lookup(terms[0]),terms[0]);
    if (matches.size) break;
    let paused = incomplete.has(state);
    for (const term of terms.slice(1)) {
      if (paused) {
        stages.push({stage:stage+'-alias',state:'not_attempted',count:0});
        continue;
      }
      paused = incomplete.has(collect(stage+'-alias',await lookup(term),term));
      if (matches.size) break;
    }
    if (matches.size) break;
  }
  return result();
}
