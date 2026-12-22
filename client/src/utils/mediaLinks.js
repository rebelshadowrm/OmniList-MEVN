export function aniListPath(kind, id) {
  if (!['ANIME', 'MANGA'].includes(kind) || !/^[1-9]\d{0,9}$/.test(id) || Number(id) > 2147483647) return null
  return '/' + kind.toLowerCase() + '/' + id
}

export function catalogMediaPath(ref) {
  const {provider,domain,externalId} = ref ?? {}
  if (provider === 'ANILIST') return aniListPath(domain,externalId)
  if (provider === 'TMDB' && ['MOVIE','TV'].includes(domain) && /^[1-9]\d{0,17}$/.test(externalId)) {
    return (domain === 'MOVIE' ? '/movies/' : '/tv/') + externalId
  }
  if (provider === 'OPENLIBRARY' && domain === 'BOOK' && /^OL[1-9]\d*W$/.test(externalId)) {
    return '/books/' + externalId
  }
  return null
}

export function accountMediaPath(media) {
  const paths = new Set((media.externalRefs ?? [])
    .filter(ref => ref.domain === media.kind)
    .map(catalogMediaPath).filter(Boolean))
  if (paths.size === 1) return [...paths][0]
  if (media.provisional !== false || !/^[a-f0-9]{24}$/i.test(media.id)) return null
  return ['GAME', 'AVN', 'VN'].includes(media.kind) ? '/games/' + media.id : '/works/' + media.id
}
