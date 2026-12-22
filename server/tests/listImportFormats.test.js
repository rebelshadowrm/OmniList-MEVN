const {test} = require('node:test')
const assert = require('node:assert/strict')

const formats = import('../../client/src/utils/listImportFormats.mjs')
const gdprRow = fields => ({
    series_type: 1, series_id: 93, private: 0, status: 0, score: 83, progress: 12, progress_volume: 2, ...fields,
})
const archive = rows => JSON.stringify({user: {email: 'unrelated-fixture', score_type: 4}, activities: ['unrelated-fixture'], lists: rows})

test('AniList GDPR type and status codes independently of score display', async () => {
    const {prepareList} = await formats
    const fixture = archive([
        gdprRow({series_type: 0, status: 0}),
        ...Array.from({length: 6}, (_, status) => gdprRow({status, notes: 'unrelated-fixture', title: 'unrelated-fixture', score: status === 0 ? 0 : 83})),
    ])
    const result = prepareList(fixture, 'anilist-gdpr')
    assert.deepEqual(result.counts, {total: 7, filtered: 1, private: 0, invalid: 0})
    assert.deepEqual(result.rows.map(row => row.status), ['reading', 'planning', 'completed', 'dropped', 'on-hold', 'reading'])
    assert.deepEqual(result.rows.map(row => row.rating), [undefined, 8.3, 8.3, 8.3, 8.3, 8.3])
    assert.ok(result.rows.every(row => row.progressVolumes === 2))
    assert.ok(!JSON.stringify(result).includes('unrelated-fixture'))
    const anime = prepareList(fixture, 'anilist-gdpr', {filter: 'ANIME'})
    assert.deepEqual(anime.rows.map(row => row.status), ['watching'])
    const mixed = prepareList(fixture, 'anilist-gdpr', {filter: 'ALL'})
    assert.equal(mixed.rows.length, 7)
    assert.ok(!Object.hasOwn(mixed.rows[0], 'progressVolumes'))
})

test('AniList GDPR rejects unknown types, statuses, privacy flags, and non-integer scores', async () => {
    const {prepareList} = await formats
    const fixture = archive([
        gdprRow({private: 1}), gdprRow({private: null}), gdprRow({status: 6}),
        gdprRow({series_type: 2}), gdprRow({score: 8.3}), gdprRow({progress_volume: -1}),
    ])
    const result = prepareList(fixture, 'anilist-gdpr')
    assert.deepEqual(result.counts, {total: 6, filtered: 0, private: 1, invalid: 5})
    assert.deepEqual(result.rows, [])
    assert.throws(() => prepareList(archive(Array(3001).fill(gdprRow())), 'anilist-gdpr'), /3,000 rows/)
    assert.throws(() => prepareList(fixture, 'anilist-collection', {scoreFormat: 'POINT_100'}), /No list rows/)
})

test('MediaListCollection uses an independent score scale and requires a public privacy flag', async () => {
    const {prepareList} = await formats
    const entry = {mediaId: 151, status: 'PAUSED', score: 4, progress: 5, progressVolumes: 1, notes: 'skip test note'}
    const file = {data: {manga: {lists: [{entries: [entry, {...entry, private: true}, {...entry, private: false}]}]}}}
    const result = prepareList(JSON.stringify(file), 'anilist-collection', {scoreFormat: 'POINT_5'})
    assert.deepEqual(result.counts, {total: 3, filtered: 0, private: 1, invalid: 1})
    assert.deepEqual(result.rows, [{
        row: 3, provider: 'ANILIST', mediaType: 'MANGA', id: 151,
        status: 'on-hold', rating: 8, progress: 5, progressVolumes: 1,
    }])
})

test('OmniList backup restores only normalized tracking with matching IDs', async () => {
    const {prepareList} = await formats
    const media = {id: '665000000000000000000003', kind: 'MANGA', title: 'Fixture',
        externalRefs: [{provider: 'ANILIST', domain: 'MANGA', externalId: '80'}]}
    const tracking = {type: 'tracking', deleted: false, value: {media, status: 'reading',
        rating: 8.1, progress: 12, progressVolumes: 2, readingSources: ['private value'], notes: 'private note'}}
    const result = prepareList(JSON.stringify({format: 'omnilist-companion', version: 1,
        tracking: [tracking, {...tracking, deleted: true}], collections: ['excluded']}), 'omnilist')
    assert.deepEqual(result.counts, {total: 2, filtered: 1, private: 0, invalid: 0})
    assert.deepEqual(result.rows, [{row: 1, mediaType: 'MANGA', provider: 'ANILIST', id: 80, omniListId: media.id,
        status: 'reading', progress: 12, rating: 8.1, title: 'Fixture', progressVolumes: 2}])
})
