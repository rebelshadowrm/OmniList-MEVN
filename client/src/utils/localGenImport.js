export const LOCALGEN_LIMIT = 10_000_000
const maxRows = 3000
const grades = new Map([['_S', 9.5], ['S', 9.5], ['A', 8.5], ['B', 7.5], ['C', 6.5], ['D', 5]])
const patterns = {VNDB: /^v[1-9]\d{0,15}$/i, F95: /^[1-9]\d{0,15}$/}
const cleanTitle = (title, fallback) => typeof title === 'string' && title.trim()
  ? title.trim().slice(0, 200) : fallback

export function localGenRows(text) {
  let data
  try { data = JSON.parse(text.replace(/^\uFEFF/, '')) } catch { throw new Error('This file is not valid JSON.') }
  if (data?.format !== 'omnilist.avn-local-import.v1' || !Array.isArray(data.items)
      || !data.items.length || data.items.length > maxRows) {
    throw new Error('Choose a LocalGen v1 export containing 1 to 3,000 items.')
  }
  return data.items.map((item, i) => {
    const key = 'localgen-' + (i + 1)
    const title = cleanTitle(item?.title, 'LocalGen row ' + (i + 1))
    const provider = typeof item?.lookup?.provider === 'string' ? item.lookup.provider.toUpperCase() : ''
    const id = item?.lookup?.externalId
    const providerId = typeof id === 'string' ? id.trim().toLowerCase() : ''
    const seed = grades.get(typeof item?.personalTier === 'string' ? item.personalTier.toUpperCase() : '')
    const matchedFolderSeed = seed !== undefined && item.score === seed * 10 ? seed : null
    const candidates = Array.isArray(item?.lookup?.candidates) ? item.lookup.candidates : []
    // The old generator chose a best VNDB hit, even when it was uncertain.
    const uncertain = item?.review?.required === true
      || (candidates.length > 0 && !(Number.isFinite(item?.confidence?.title) && item.confidence.title >= .82))
    const valid = Object.hasOwn(patterns, provider) && patterns[provider].test(providerId)
    return {key, title, seed: matchedFolderSeed, reference: valid ? {key, provider, providerId} : null,
      state: uncertain ? 'legacy-review' : valid ? 'pending' : 'unlinked'}
  })
}

// These are the only fields from a LocalGen archive that cross the network.
export function localGenImportRow(row, seed) {
  return {media: {id: row.omniListId, externalRefs: [
    {provider: row.reference.provider, domain: 'GAME', externalId: row.reference.providerId},
  ]}, baseRevision: 0, patch: seed && row.seed != null ? {rating: row.seed} : {}}
}
