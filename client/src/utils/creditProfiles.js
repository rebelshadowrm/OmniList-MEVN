export function creditApiPath({provider, kind, id, mediaType, mediaId}) {
  const part = value => encodeURIComponent(`${value ?? ''}`)
  if (provider === 'tmdb' && kind === 'character') return `/api/credits/tmdb/character/${part(mediaType)}/${part(mediaId)}/${part(id)}`
  return `/api/credits/${part(provider)}/${part(kind)}/${part(id)}`
}

export function mergeCreditGroups(previous, incoming) {
  return Object.fromEntries(Object.entries(incoming).map(([key, group]) => [key, {
    ...group,
    items: [...new Map([...(previous[key]?.items ?? []), ...group.items].map(item => [item.key, item])).values()],
  }]))
}

export function initialCreditGroup(profile) {
  const groups = profile.groups
  const occupation = profile.facts?.find(fact => ['Known for', 'Occupations'].includes(fact.label))?.value ?? ''
  const preferred = profile.provider === 'TMDB' && occupation && occupation !== 'Acting' ? 'crew'
      : profile.provider === 'ANILIST' && occupation && !/voice|actor|actress|seiyu/i.test(occupation) ? 'staff' : null
  if (preferred && groups[preferred]?.items.length) return preferred
  return Object.keys(groups).find(key => groups[key].items.length) ?? Object.keys(groups)[0]
}
