import {discoverySource, sourceKey} from './game-source.js';

const states = new Set(['exact','candidates','unmatched']);
const safeText = value => typeof value === 'string' && value.trim() && value.length <= 300 &&
  !/[\x00-\x1f\x7f]|:\/\//.test(value);
const standardKey = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

export function readCatalogResults(data, expectedKey) {
  if (!Array.isArray(data?.items) || data.items.length > 5000) throw new Error('Expected a Catalog Resolve response with an items array.');
  const result = new Map();
  for (const item of data.items) {
    const game = discoverySource(item?.key);
    const validKey = typeof item?.key === 'string' &&
      (standardKey.test(item.key) || game && sourceKey(game.provider, game.externalId) === item.key);
    if (!validKey || result.has(item.key) ||
        !states.has(item.state) || (expectedKey !== undefined && item.key !== expectedKey) ||
        (item.state === 'exact' && !safeText(item.omniListId)) ||
        (item.candidates !== undefined && (!Array.isArray(item.candidates) || item.candidates.length > 100))) {
      throw new Error('Catalog Resolve response has an invalid or unexpected item.');
    }
    const candidates = item.state === 'candidates' ? (item.candidates ?? []).flatMap(candidate => {
      if (safeText(candidate)) return [{omniListId:candidate}];
      const id = candidate?.omniListId ?? candidate?.id;
      if (!safeText(id)) return [];
      return [{omniListId:id, ...(safeText(candidate.title) && {title:candidate.title}),
        ...(safeText(candidate.developer) && {developer:candidate.developer})}];
    }) : null;
    result.set(item.key, {state:item.state, ...(item.state === 'exact' && {omniListId:item.omniListId}),
      ...(candidates && {candidates, candidateCount:item.candidates?.length ?? 0})});
  }
  if (expectedKey !== undefined && !result.has(expectedKey)) throw new Error('Catalog Resolve returned no item for the requested identity.');
  return result;
}

// This adapter is deliberately separate from archive and preview flows.
export async function resolveCatalogItem(origin, key, {token, fetcher = fetch} = {}) {
  const base = new URL(origin);
  if (!['127.0.0.1','localhost','[::1]'].includes(base.hostname) || !['http:','https:'].includes(base.protocol) ||
      base.username || base.password) throw new Error('Catalog Resolve requires an explicit loopback origin.');
  const game = discoverySource(key);
  if (!game || sourceKey(game.provider, game.externalId) !== key) throw new Error('Supply one canonical provider identity.');
  const response = await fetcher(base.origin + '/api/companion/catalog/resolve', {
    method:'POST', credentials:'omit', redirect:'error', cache:'no-store', signal:AbortSignal.timeout(8000),
    headers:{'Content-Type':'application/json', ...(token && {Authorization:'Bearer ' + token})},
    body:JSON.stringify({items:[{key, provider:game.provider, providerId:game.externalId}]}),
  });
  if (!response.ok) throw new Error('Catalog Resolve returned HTTP ' + response.status + '.');
  return readCatalogResults(await response.json(), key).get(key);
}
