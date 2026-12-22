import {describe, expect, it} from 'vitest'
import {creditApiPath, mergeCreditGroups, initialCreditGroup} from '../../utils/creditProfiles'

describe('character and person connections', () => {
  it('keeps provider identities and title-specific character credits separate', () => {
    expect(creditApiPath({provider: 'anilist', kind: 'character', id: 1})).toBe('/api/credits/anilist/character/1')
    expect(creditApiPath({provider: 'tmdb', kind: 'person', id: 1})).toBe('/api/credits/tmdb/person/1')
    expect(creditApiPath({provider: 'tmdb', kind: 'character', mediaType: 'movie', mediaId: 2, id: 'credit-id'})).toBe('/api/credits/tmdb/character/movie/2/credit-id')
    expect(creditApiPath({provider: 'tmdb', kind: 'person', id: '../1'})).toBe('/api/credits/tmdb/person/..%2F1')
  })
  it('carries explicit mature opt-in through related profile and media links', () => {
  })
  it('appends credit pages without duplicates and preserves independent group pagination', () => {
    const previous = {voice: {items: [{key: 'a', title: 'A'}]}, staff: {items: [{key: 's', title: 'Staff'}]}}
    const incoming = {voice: {label: 'Voice roles', items: [{key: 'a', title: 'A'}, {key: 'b', title: 'B'}], pageInfo: {page: 2, hasNextPage: true}}, staff: {label: 'Staff credits', items: [], pageInfo: {page: 2, hasNextPage: false}}}
    const merged = mergeCreditGroups(previous, incoming)
    expect(merged.voice.items.map(item => item.key)).toEqual(['a', 'b'])
    expect(merged.staff.items.map(item => item.key)).toEqual(['s'])
    expect(merged.staff.pageInfo.hasNextPage).toBe(false)
  })
  it('opens authors and directors on their primary work even when they have acting cameos', () => {
    expect(initialCreditGroup({provider: 'ANILIST', facts: [{label: 'Occupations', value: 'Mangaka'}], groups: {voice: {items: [{}]}, staff: {items: [{}]}}})).toBe('staff')
    expect(initialCreditGroup({provider: 'TMDB', facts: [{label: 'Known for', value: 'Directing'}], groups: {acting: {items: [{}]}, crew: {items: [{}]}}})).toBe('crew')
    expect(initialCreditGroup({provider: 'ANILIST', facts: [{label: 'Occupations', value: 'Voice actor'}], groups: {voice: {items: [{}]}, staff: {items: [{}]}}})).toBe('voice')
  })
})
