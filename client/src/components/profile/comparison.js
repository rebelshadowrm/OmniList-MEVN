export const categories = {
  ANIME:'Anime', MANGA:'Manga & comics', GAME:'Games', VN:'Visual novels', MOVIE:'Movies', TV:'TV', BOOK:'Books',
}

export const shared = row => row.you !== undefined && row.them !== undefined
export const rated = row => Number.isFinite(row.you) && Number.isFinite(row.them)
export const difference = row => Math.round(Math.abs(row.you - row.them) * 10) / 10

export function summary(rows) {
  const both = rows.filter(shared)
  const scores = both.filter(rated)
  const mine = rows.filter(row => row.them === undefined).length
  const close = scores.filter(row => difference(row) <= 1).length
  return {
    mine, theirs:rows.length - both.length - mine, both:both.length, rated:scores.length, close,
    overlap: rows.length ? Math.round(100 * both.length / rows.length) : null,
    gap:scores.length ? scores.reduce((total,row) => total + difference(row),0) / scores.length : null,
  }
}

// Absolute gaps keep opposite preferences from cancelling each other out.
// Each work counts once in every group it belongs to.
export function groupScores(rows, facets) {
  const groups = new Map()
  for (const row of rows) {
    if (!rated(row)) continue
    for (const id of row.facets) {
      if (!groups.has(id)) groups.set(id,{id,...facets[id],count:0,you:0,them:0,gap:0})
      const group = groups.get(id)
      group.count++
      group.you += row.you
      group.them += row.them
      group.gap += difference(row)
    }
  }
  return [...groups.values()].map(group => ({
    ...group, you:group.you / group.count, them:group.them / group.count, gap:group.gap / group.count,
  }))
}

export function distribution(rows) {
  // Use the very same titles on each side, including fractional ratings.
  const bins = Array.from({length:10}, (_,index) => ({label:index + 1, you:0, them:0}))
  for (const row of rows) {
    if (!rated(row)) continue
    bins[Math.ceil(row.you) - 1].you++
    bins[Math.ceil(row.them) - 1].them++
  }
  return {bins, peak:Math.max(1,...bins.flatMap(bin => [bin.you,bin.them]))}
}

const byTitle = (a,b) => a.title.localeCompare(b.title)
export function titles(rows, mode, query) {
  const term = query.trim().toLowerCase()
  const matches = rows.filter(row => {
    if (!row.title.toLowerCase().includes(term)) return false
    if (mode === 'mine') return row.them === undefined
    if (mode === 'theirs') return row.you === undefined
    if (mode === 'both') return shared(row)
    return rated(row)
  })
  const multiplier = mode === 'closest' ? 1 : -1
  return matches.sort(mode === 'closest' || mode === 'furthest'
    ? (a,b) => multiplier * (difference(a) - difference(b)) || byTitle(a,b) : byTitle)
}
