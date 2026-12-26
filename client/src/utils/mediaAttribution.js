const labels = {ANILIST: 'AniList', TMDB: 'TMDB', KITSU:'Kitsu', MANGAUPDATES:'MangaUpdates', MANGABAKA:'MangaBaka', OPENLIBRARY:'Open Library'}

function sourceUrl(provider, domain, id) {
  if (provider === 'ANILIST' && /^\d+$/.test(id) && ['ANIME', 'MANGA'].includes(domain)) return `https://anilist.co/${domain.toLowerCase()}/${id}`
  if (provider === 'TMDB' && /^\d+$/.test(id) && ['MOVIE', 'TV'].includes(domain)) return `https://www.themoviedb.org/${domain === 'MOVIE' ? 'movie' : 'tv'}/${id}`
  return null
}

export function mediaAttributions(media = {}) {
  if (!media) return []
  const refs = media.linkedSources?.length ? media.linkedSources : [media.entityRef ?? {
    provider: media.source, domain: media.mediaType, externalId: media.sourceId ?? media.id,
  }]
  const seen = new Set()
  return refs.flatMap(ref => {
    if (!labels[ref.provider] || seen.has(ref.provider)) return []
    seen.add(ref.provider)
    return [{name: labels[ref.provider], provider: ref.provider, url: sourceUrl(ref.provider, ref.domain, `${ref.externalId ?? ''}`)}]
  })
}
