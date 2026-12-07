import {readFileSync} from 'node:fs'
import {describe, expect, it} from 'vitest'
import {localGenImportRow, localGenRows} from './localGenImport'

const archive = readFileSync(new URL('../../../shared/companion/v1/fixtures/localgen-v1.synthetic.json', import.meta.url), 'utf8')

describe('LocalGen v1 upload', () => {
  it('projects only provider IDs for lookup and leaves uncertain evidence for review', () => {
    const rows = localGenRows(archive)
    expect(rows.map(row => row.state)).toEqual(['pending', 'pending', 'pending', 'legacy-review', 'unlinked'])
    expect(rows.filter(row => row.state === 'pending').map(row => row.reference)).toEqual([
      {key: 'localgen-1', provider: 'VNDB', providerId: 'v932401'},
      {key: 'localgen-2', provider: 'F95', providerId: '932401'},
      {key: 'localgen-3', provider: 'VNDB', providerId: 'v932499'},
    ])
  })

  it('excludes paths, versions, scores and status apart from explicitly enabled grade seeds', () => {
    const row = {...localGenRows(archive)[0], omniListId: '665000000000000000000001'}
    const ungraded = localGenImportRow(row, false)
    expect(ungraded).toEqual({media: {id: row.omniListId, externalRefs: [
      {provider: 'VNDB', domain: 'GAME', externalId: 'v932401'},
    ]}, baseRevision: 0, patch: {}})
    expect(localGenImportRow(row, true)).toEqual({...ungraded, patch: {rating: 8.5}})
  })
})
