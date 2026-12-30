export const MAX_ROWS = 3_000
const MAX_BYTES = 12_000_000
const MAX_PROGRESS = 1_000_000

// Numeric storage codes are for the GDPR archive only. See docs/list-transfer.md.
const gdprTypes = ['ANIME', 'MANGA']
const gdprStatuses = ['active', 'planning', 'completed', 'dropped', 'on-hold', 'active']
const graphStatuses = new Map([
  ['CURRENT', 'active'], ['PLANNING', 'planning'], ['COMPLETED', 'completed'],
  ['DROPPED', 'dropped'], ['PAUSED', 'on-hold'], ['REPEATING', 'active'],
])
const malStatuses = new Map([
  ['Watching', 'active'], ['Reading', 'active'], ['Plan to Watch', 'planning'],
  ['Plan to Read', 'planning'], ['Completed', 'completed'], ['Dropped', 'dropped'],
  ['On-Hold', 'on-hold'],
])
const scoreMax = {POINT_100: 100, POINT_10_DECIMAL: 10, POINT_10: 10, POINT_5: 5, POINT_3: 3}
const integer = (value, min, max) => Number.isInteger(value) && value >= min && value <= max
const fail = message => { throw new Error(message) }

export async function readListFile(file) {
  if (file.size > MAX_BYTES) fail('The file exceeds 12 MB.')
  const magic = new Uint8Array(await file.slice(0, 2).arrayBuffer())
  let stream = file.stream()
  if (file.name.toLowerCase().endsWith('.gz') || (magic[0] === 31 && magic[1] === 139)) {
    if (typeof DecompressionStream === 'undefined') fail('This browser needs the uncompressed XML file.')
    stream = stream.pipeThrough(new DecompressionStream('gzip'))
  }
  const reader = stream.getReader()
  const chunks = []
  let bytes = 0
  try {
    while (true) {
      const {done, value} = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_BYTES) {
        await reader.cancel()
        fail('The extracted file exceeds 12 MB.')
      }
      chunks.push(value)
    }
    return new TextDecoder('utf-8', {fatal: true}).decode(await new Blob(chunks).arrayBuffer())
  } finally {
    reader.releaseLock()
  }
}

function parseJson(text) {
  try { return JSON.parse(text) } catch { fail('The file is not valid JSON.') }
}

function normalized(row, provider, mediaType, id, status, progress, score, extras = {}) {
  if (!integer(id, 1, 2_147_483_647)) return 'Invalid provider ID'
  if (!status) return 'Unknown list status'
  if (!integer(progress, 0, MAX_PROGRESS)) return 'Invalid progress'
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 10) return 'Invalid score'
  return {
    row, provider, mediaType, id,
    status: status === 'active' ? (mediaType === 'MANGA' ? 'reading' : 'watching') : status,
    progress,
    ...(score > 0 && {rating: score}),
    ...extras,
  }
}

function gdprRow(entry, row, filter) {
  if (!entry || !integer(entry.series_type, 0, 1)) return 'Unknown AniList media type'
  const type = gdprTypes[entry.series_type]
  if (filter !== 'ALL' && type !== filter) return 'filtered'
  if (entry.private === 1) return 'private'
  if (entry.private !== 0) return 'Unknown privacy flag'
  if (!integer(entry.score, 0, 100)) return 'Invalid score'
  if (!integer(entry.progress_volume, 0, MAX_PROGRESS)) return 'Invalid volume progress'
  return normalized(row, 'ANILIST', type, entry.series_id,
    gdprStatuses[integer(entry.status, 0, 5) ? entry.status : -1], entry.progress, entry.score / 10,
    type === 'MANGA' ? {progressVolumes: entry.progress_volume} : {})
}

function readCollection(file, options) {
  const data = file?.data ?? file
  const format = options.scoreFormat || file?.scoreFormat
  if (!Object.hasOwn(scoreMax, format)) fail('Choose the score format used for MediaListCollection.')
  const rows = []
  for (const [key, groupType] of [['MediaListCollection', options.collectionType], ['anime', 'ANIME'], ['manga', 'MANGA']]) {
    if (!Object.hasOwn(data ?? {}, key)) continue
    const collection = data[key]
    if (!Array.isArray(collection?.lists)) fail('Expected AniList MediaListCollection lists.')
    for (const list of collection.lists) {
      if (!Array.isArray(list?.entries)) fail('Expected AniList MediaListCollection entries.')
      if (rows.length + list.entries.length > MAX_ROWS) fail('The file exceeds 3,000 rows.')
      for (const entry of list.entries) {
        if (entry?.private === true) { rows.push('private'); continue }
        if (entry?.private !== false) { rows.push('Unknown privacy flag'); continue }
        const media = entry?.media
        const type = media?.type ?? groupType
        if (type !== 'ANIME' && type !== 'MANGA') { rows.push('Unknown AniList media type'); continue }
        const title = media?.title?.userPreferred || media?.title?.english || media?.title?.romaji || media?.title?.native
        const total = type === 'MANGA' ? media?.chapters : media?.episodes
        const volumes = type === 'MANGA' ? entry?.progressVolumes : null
        const score = entry?.score ?? 0
        rows.push(normalized(rows.length + 1, 'ANILIST', type, media?.id ?? entry?.mediaId,
          graphStatuses.get(entry?.status), entry?.progress ?? 0, typeof score === 'number' ? score / scoreMax[format] * 10 : NaN,
          {
            ...(typeof title === 'string' && title.trim().length > 0 && title.trim().length <= 500 && {title: title.trim()}),
            ...(integer(total, 1, MAX_PROGRESS) && {progressTotal: total}),
            ...(integer(volumes, 0, MAX_PROGRESS) && {progressVolumes: volumes}),
          }))
      }
    }
  }
  return rows
}

function readMal(text) {
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) fail('XML declarations for document types and entities are unsupported.')
  const document = new DOMParser().parseFromString(text, 'application/xml')
  if (document.documentElement?.tagName !== 'myanimelist' || document.querySelector('parsererror')) {
    fail('Expected a valid MyAnimeList XML export.')
  }
  const entries = [...document.documentElement.children].filter(element => ['anime', 'manga'].includes(element.tagName))
  if (entries.length > MAX_ROWS) fail('The file exceeds 3,000 rows.')
  return entries.map((element, index) => {
    const type = element.tagName === 'anime' ? 'ANIME' : 'MANGA'
    const get = tag => element.querySelector(':scope > ' + tag)?.textContent?.trim() ?? ''
    const number = tag => /^\d+$/.test(get(tag)) ? Number(get(tag)) : NaN
    const title = get('series_title')
    const privacy = get('private')
    if (privacy === '1' || privacy === 'true') return 'private'
    if (privacy && privacy !== '0' && privacy !== 'false') return 'Unknown privacy flag'
    if (!title || title.length > 500) return 'Missing or invalid MAL title'
    const total = number(type === 'ANIME' ? 'series_episodes' : 'series_chapters')
    const volumes = number('my_read_volumes')
    return normalized(index + 1, 'MAL', type,
      number(type === 'ANIME' ? 'series_animedb_id' : 'series_mangadb_id'),
      malStatuses.get(get('my_status')),
      number(type === 'ANIME' ? 'my_watched_episodes' : 'my_read_chapters'), number('my_score'),
      {
        title,
        ...(integer(total, 1, MAX_PROGRESS) && {progressTotal: total}),
        ...(type === 'MANGA' && integer(volumes, 0, MAX_PROGRESS) && {progressVolumes: volumes}),
      })
  })
}

const portableKinds = new Set(['ANIME', 'MANGA', 'GAME', 'VN', 'AVN'])
const portableStatuses = new Set(['planning', 'watching', 'reading', 'playing', 'completed', 'paused', 'dropped', 'on-hold', 'repeating'])
const gameProviders = new Set(['F95', 'VNDB', 'ITCHIO', 'STEAM', 'IGDB'])

function portableReference(ref, kind) {
  const provider = ref?.provider
  const value = String(ref?.externalId ?? '')
  if (['ANIME', 'MANGA'].includes(kind)) {
    if (['MAL', 'ANILIST'].includes(provider) && /^[0-9]+$/.test(value) && integer(Number(value), 1, 2_147_483_647)) {
      return {provider, id: Number(value)}
    }
  } else if (gameProviders.has(provider) && /^[a-z0-9][a-z0-9_.-]{0,79}(?:[/][a-z0-9][a-z0-9_.-]{0,79})?$/i.test(value)) {
    return {provider, id: value}
  }
  return null
}

function readOmniList(archive) {
  const companion = archive?.format === 'omnilist-companion'
  const entries = companion ? archive.tracking : archive?.entries
  if (archive?.version !== 1 || (!companion && archive?.format !== 'omnilist-list') || !Array.isArray(entries)) {
    fail('Expected an OmniList v1 account backup or list export.')
  }
  if (entries.length > MAX_ROWS) fail('The file exceeds 3,000 rows.')
  return entries.map((entry, index) => {
    if (companion && (entry?.type !== 'tracking' || entry.deleted !== false)) return 'filtered'
    const value = companion ? entry.value : entry
    const kind = companion ? value?.media?.kind : value?.mediaType
    if (!portableKinds.has(kind)) return 'filtered'
    const media = value?.media
    const canonical = companion && typeof media?.id === 'string' && /^[a-f0-9]{24}$/.test(media.id) ? media.id : null
    const refs = companion ? (Array.isArray(media?.externalRefs) ? media.externalRefs : []) :
      [{provider: value.source, externalId: value.externalId}]
    const ref = refs.map(candidate => portableReference(candidate, kind)).find(Boolean)
    if (!canonical && !ref) return 'No supported provider or OmniList identity'
    const status = value.status
    if (!portableStatuses.has(status)) return 'Unknown list status'
    const progress = value.progress == null || value.progress === -1 ? null : value.progress
    const validProgress = progress === null || (Number.isFinite(progress) && progress >= 0 && progress <= 1_000_000 &&
      (!['ANIME', 'MANGA'].includes(kind) || Number.isInteger(progress)))
    if (!validProgress) return 'Invalid progress'
    const rating = value.rating == null || value.rating === -1 ? 0 : value.rating
    if (!Number.isFinite(rating) || rating < 0 || rating > 10) return 'Invalid score'
    const title = companion ? media?.title : value.title
    return {row: index + 1, mediaType: kind, ...(ref ?? {}), ...(canonical && {omniListId: canonical}),
      status, progress, ...(rating > 0 && {rating}), ...(typeof title === 'string' && {title: title.slice(0, 500)}),
      ...(integer(value.progressTotal, 0, MAX_PROGRESS) && {progressTotal: value.progressTotal}),
      ...(kind === 'MANGA' && integer(value.progressVolumes, 0, MAX_PROGRESS) && {progressVolumes: value.progressVolumes})}
  })
}

export function prepareList(text, format, options = {}) {
  let parsed
  if (format === 'mal-xml') {
    parsed = readMal(text)
  } else if (format === 'anilist-gdpr') {
    const archive = parseJson(text)
    if (!Array.isArray(archive?.lists)) fail('Expected AniList GDPR Data Download with a lists array.')
    if (archive.lists.length > MAX_ROWS) fail('The file exceeds 3,000 rows.')
    const filter = options.filter ?? 'MANGA'
    if (!['MANGA', 'ANIME', 'ALL'].includes(filter)) fail('Choose a media type.')
    parsed = archive.lists.map((entry, index) => gdprRow(entry, index + 1, filter))
  } else if (format === 'anilist-collection') {
    parsed = readCollection(parseJson(text), options)
  } else if (format === 'omnilist') {
    parsed = readOmniList(parseJson(text))
  } else {
    fail('Choose a supported import format.')
  }

  if (!parsed.length) fail('No list rows found.')
  const counts = {total: parsed.length, filtered: 0, private: 0, invalid: 0}
  const rows = []
  const issues = []
  parsed.forEach((value, index) => {
    if (value === 'filtered' || value === 'private') counts[value]++
    else if (typeof value === 'string') {
      counts.invalid++
      issues.push({row: index + 1, reason: value})
    } else rows.push(value)
  })
  return {rows, counts, issues}
}
