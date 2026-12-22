export const readingViews = [
  ['all', 'All saved places'], ['current', 'Currently reading'], ['planned', 'Plan to Read'],
  ['fifty', '50+ chapters'], ['hundred', '100+ chapters'],
  ['finish', 'Finished series to complete'], ['rate', 'Completed and unrated'], ['review', 'Needs review'],
]

const hasRating = value => Number.isFinite(value) && value >= 0 && value <= 10

export function inReadingView(row, view) {
  const place = row.reading
  if (!place) return false
  switch (view) {
    case 'current': return ['reading','repeating'].includes(row.status)
    case 'planned': return row.status === 'planning'
    case 'fifty':
    case 'hundred': return Math.max(place.chapterCount ?? 0, place.position ?? 0) >= (view === 'fifty' ? 50 : 100)
    case 'finish': return place.publishedComplete && !['completed','dropped'].includes(row.status)
    case 'rate': return row.status === 'completed' && !hasRating(row.rating)
    case 'review': return !place.url || place.resolution !== 'identified'
    default: return true
  }
}

export const gameViews = [
  ['all', 'All games'], ['interested', 'Interested'], ['ignored', 'Ignored'],
  ['installed', 'Installed'], ['uninstalled', 'Uninstalled'], ['unstarted', 'Unstarted'],
  ['unrated', 'Unrated'], ['updates', 'Update available'], ['unresolved', 'Needs review'],
]

// Use the same explicit grade mapping as Desktop. A source title, a folder name
// and a private interest are never evidence of either an installation or a play.
export function personalGrade(row) {
  const rating = row.library?.rating
  if (hasRating(rating)) return ({9:'S',8:'A',7:'B',6:'C',5:'D'})[rating] ?? ''
  const tier = row.personal?.personalTier
  return ['S','_S','A','B','C','D'].includes(tier) ? tier.replace('_','') : ''
}

export function inGameView(row, view) {
  switch (view) {
    case 'interested': return row.state === 'watchlist'
    case 'ignored': return row.state === 'ignored'
    case 'installed': return row.installation === 'installed'
    case 'uninstalled': return row.installation === 'not_installed'
    case 'unstarted': return (row.personalStatus === 'planning' || (!row.personalStatus && row.installation === 'installed' &&
      row.personal?.status === 'unstarted')) && !row.lastPlayedAt && !row.lastPlayedVersion && !(row.library?.progress > 0)
    case 'unrated': return !hasRating(row.library?.rating) && !personalGrade(row)
    case 'updates': return row.sources.some(source => source.versionState === 'newer' && source.freshness === 'fresh')
    case 'unresolved': return ['unresolved','rejected'].includes(row.decision) ||
      row.sources.some(source => source.versionState === 'review' || source.freshness === 'stale')
    default: return true
  }
}

export function nextGameAction(row) {
  if (row.state === 'ignored') return 'Ignored. Change the observation state to put this game back on your list.'
  if (row.decision === 'rejected') return 'Match rejected. Check the source ID before choosing another game.'
  if (!row.entityId || row.decision === 'unresolved') return 'Check the source ID or confirm a match before adding this game.'
  if (row.sources.some(source => source.freshness === 'stale')) return 'The release record is stale. Check updates before comparing versions.'
  if (row.sources.some(source => source.versionState === 'review')) return 'Version labels differ. Compare the release and your selected copy manually.'
  if (inGameView(row,'updates')) return 'A newer release is available. Review the version and copy in Desktop.'
  if (row.sources.some(source => source.freshness === 'unknown')) return 'Check updates to verify the source and latest release.'
  if (!row.library) return 'Add this game to your library when you are ready to track it.'
  if (row.installation === 'installed' && row.sources.some(source => source.versionState === 'unknown'))
    return 'The installed copy and source may use different channels. Check which copy matches this release.'
  if (inGameView(row,'unstarted')) return 'Plan to play. Record your first play separately from installation.'
  if (inGameView(row,'unrated')) return 'Open the game to add a rating.'
  return ''
}
