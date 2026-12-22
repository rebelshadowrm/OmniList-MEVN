export function aniListPath(kind, id) {
  if (!['ANIME', 'MANGA'].includes(kind) || !/^[1-9]\d{0,9}$/.test(id) || Number(id) > 2147483647) return null
  return '/' + kind.toLowerCase() + '/' + id
}

export function accountMediaPath(media) {
  const paths = new Set((media.externalRefs ?? [])
    .filter(ref => ref.provider === 'ANILIST' && ref.domain === media.kind)
    .map(ref => aniListPath(media.kind, ref.externalId)).filter(Boolean))
  if (paths.size === 1) return [...paths][0]
  if (media.provisional !== false || !/^[a-f0-9]{24}$/i.test(media.id)) return null
  return ['GAME', 'AVN', 'VN'].includes(media.kind) ? '/games/' + media.id : '/works/' + media.id
}
