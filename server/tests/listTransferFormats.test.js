const {test} = require('node:test')
const assert = require('node:assert/strict')
const {parseTransfer, writeCsv, parseCsv, MAX_ROWS} = require('../utils/listTransferFormats')

test('native CSV round-trips quotes, multiline notes, formula prefixes and version context', async () => {
    const entry = {mediaType: 'AVN', source: 'F95', externalId: '294820', title: '=Game, "title"', status: 'playing', progress: 25, rating: 8,
        notes: "'Personal\r\nnotes, quoted \"text\"", personalTags: ['tag, one', 'two'],
        installedVersion: {value: 'Chapter 2', source: 'F95', externalId: '294820', platform: 'Windows'}}
    const csv = writeCsv([entry])
    assert.match(csv, /'=Game/)
    const parsed = await parseTransfer(csv, 'omnilist-csv')
    assert.equal(parsed.rows[0].entry.title, entry.title)
    assert.equal(parsed.rows[0].entry.notes, entry.notes)
    assert.deepEqual(parsed.rows[0].entry.personalTags, entry.personalTags)
    assert.equal(parsed.rows[0].entry.mediaType, 'GAME')
    assert.deepEqual(parsed.rows[0].entry.installedVersion.source, {source: 'F95', externalId: '294820'})
})

test('reject malformed CSV, unsafe XML and unsupported JSON versions', async () => {
    assert.throws(() => parseCsv('mediaType,externalId,title\nANIME,1,"unfinished'))
    assert.throws(() => parseCsv('mediaType,externalId,title\nANIME,1,"title"junk'))
    assert.throws(() => parseCsv('mediaType,externalId,title\nANIME,1'))
    await assert.rejects(parseTransfer('<!DOCTYPE myanimelist [<!ENTITY x "test">]><myanimelist/>', 'mal-xml'))
    await assert.rejects(parseTransfer(JSON.stringify({format: 'omnilist-list', version: 2, entries: []}), 'omnilist-json'))
    await assert.rejects(parseTransfer('x'.repeat(5_000_001), 'mal-xml'))
    await assert.rejects(parseTransfer(JSON.stringify({format: 'omnilist-list', version: 1, entries: Array(MAX_ROWS + 1).fill({})}), 'omnilist-json'))
})

test('MAL XML keeps anime/manga IDs distinct and flags invalid rows individually', async () => {
    const xml = `<myanimelist><anime><series_animedb_id>1</series_animedb_id><series_title><![CDATA[Anime & title]]></series_title><my_status>Watching</my_status><my_score>8</my_score><my_watched_episodes>3</my_watched_episodes><series_episodes>12</series_episodes></anime>
      <manga><series_mangadb_id>1</series_mangadb_id><series_title>Manga</series_title><my_status>Reading</my_status><my_score>0</my_score><my_read_chapters>25</my_read_chapters></manga>
      <anime><series_anilist_id>17</series_anilist_id><series_title>AniList tool export</series_title><my_status>Plan to Watch</my_status></anime>
      <anime><series_animedb_id>2</series_animedb_id><series_title>Invalid score</series_title><my_status>Completed</my_status><my_score>11</my_score></anime></myanimelist>`
    const result = await parseTransfer(xml, 'mal-xml')
    assert.equal(result.rows[0].entry.source, 'MAL')
    assert.equal(result.rows[0].entry.progress, 3)
    assert.equal(result.rows[1].entry.source, 'ANILIST')
    assert.equal(result.rows[1].entry.externalId, '17')
    assert.match(result.rows[2].error, /rating/)
    assert.equal(result.rows[3].entry.mediaType, 'MANGA')
    assert.equal(result.rows[3].entry.progress, 25)
})

test('AniList uses media IDs, explicit score scales, and preserves private membership', async () => {
    const file = {data: {MediaListCollection: {lists: [{entries: [
        {id: 999, mediaId: 17, status: 'REPEATING', score: 85, progress: 3, media: {id: 17, type: 'ANIME', title: {romaji: 'Title'}, episodes: 12}},
        {mediaId: 18, private: true, status: 'PLANNING', media: {id: 18, type: 'ANIME', title: {romaji: 'Private'}}},
    ]}]}}}
    await assert.rejects(parseTransfer(JSON.stringify(file), 'anilist-json'), /score format/)
    const {rows} = await parseTransfer(JSON.stringify(file), 'anilist-json', {scoreFormat: 'POINT_100'})
    assert.equal(rows[0].entry.externalId, '17')
    assert.equal(rows[0].entry.rating, 8.5)
    assert.equal(rows[0].entry.status, 'watching')
    assert.equal(rows[1].entry.visibility, 'private')
})

test('AniList reading wrapper preserves decimal ratings and rereading without emitting a zero-score update', async () => {
    const file = {raw:{MediaListCollection:{lists:[{entries:[
        {status:'REPEATING',score:8.7,media:{id:31,type:'MANGA',title:{romaji:'Reading again'}}},
        {status:'COMPLETED',score:0,media:{id:32,type:'MANGA',title:{romaji:'Unscored'}}},
    ]}]}}}
    const {rows:[rated,unrated]} = await parseTransfer(JSON.stringify(file),'anilist-json',{scoreFormat:'POINT_10_DECIMAL'})
    assert.deepEqual([rated.entry.rating,rated.entry.status],[8.7,'repeating'])
    assert.equal(unrated.entry.status,'completed')
    assert.equal(Object.hasOwn(unrated.entry,'rating'),false)
})

test('normalization prevents invalid states, progress and version injection', async () => {
    const entries = [
        {mediaType: 'GAME', source: 'F95', externalId: '1', title: 'Bad progress', progress: 101},
        {mediaType: 'ANIME', externalId: '1', title: 'Bad status', status: 'playing'},
        {mediaType: 'BOOK', externalId: 'OL1W', title: 'Bad unit', progressUnit: 'chapters'},
        {mediaType: 'ANIME', externalId: '1', title: 'Bad version', installedVersion: {value: 'x'}},
    ]
    const {rows} = await parseTransfer(JSON.stringify({format: 'omnilist-list', version: 1, entries}), 'omnilist-json')
    assert.ok(rows.every(row => row.error))
})
