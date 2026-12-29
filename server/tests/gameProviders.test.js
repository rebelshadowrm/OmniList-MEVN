const test = require('node:test')
const assert = require('node:assert/strict')
const {sourceIdentity, libraryPatch, versionComparison} = require('../utils/gameInput')
const {F95CheckerCacheProvider, SelfHostedF95IndexerProvider, createF95Provider, normalizeThread} = require('../providers/f95')
const {createVndbProvider} = require('../utils/vndbProvider')
const thread = {name: 'Example VN', version: 'Chapter 2 public', status: '3', type: '1', developer: 'Example developer', score: '4.25', votes: '12', last_updated: '1700000000', LAST_CACHED: '1700000010', description: 'Description'}

test('F95 recognizes explicit former-title fields without using story text as a game name', () => {
    const description = ['A character formerly known as Aster.', 'Formerly known as Rain House',
        'Previously known as: “Rain Garden”', 'Original title: rain house',
        'Previous title: https://example.test', 'Former title: Download.zip',
        'Previously known as Someone. Later changed.', 'Formerly known as Example VN'].join('\r\n')
    const {metadata} = normalizeThread({...thread,description,aliases:['Original Garden']},'17','test')
    assert.equal(metadata.title,thread.name)
    assert.equal(metadata.description,description)
    assert.deepEqual(metadata.aliases,['Original Garden','Rain House','Rain Garden'])
})

test('source IDs normalize URLs without accepting arbitrary hosts or credentials', () => {
    for (const [provider, input, expected] of [
        ['VNDB', 'https://vndb.org/v17', 'v17'], ['VNDB', '17', 'v17'],
        ['F95', 'https://f95zone.to/threads/example-game.294820/page-2', '294820'],
        ['F95', 'https://f95zone.com/threads/294820/', '294820'],
        ['STEAM', 'https://store.steampowered.com/app/1234567/game', '1234567'],
        ['ITCHIO', 'https://some-developer.itch.io/game', 'some-developer/game'],
    ]) assert.equal(sourceIdentity(provider, input).externalId, expected)
    for (const bad of ['https://f95zone.to.evil.test/threads/12', 'https://evil.test/threads/12', 'https://x@f95zone.to/threads/12', 'https://f95zone.to:8000/threads/12', '0', '../12', 'javascript:alert(1)']) assert.throws(() => sourceIdentity('F95', bad))
})

test('both F95 adapters normalize the same wire contract and use fast timestamps', async () => {
    for (const Provider of [F95CheckerCacheProvider, SelfHostedF95IndexerProvider]) {
        const calls = []
        const provider = new Provider({baseUrl: 'http://127.0.0.1:8000', request: async url => {calls.push(url); return url.includes('/fast?') ? {'294820': 1700000000} : thread}})
        const result = await provider.getThread('294820')
        assert.equal(result.metadata.status, 'on-hold')
        assert.equal(result.metadata.rating.average, 4.25)
        assert.equal(result.metadata.rating.scale, 5)
        assert.equal(result.changeToken, '1700000000')
        assert.match(calls[1], /full\/294820\?ts=1700000000$/)
        assert.equal(provider.capabilities.search, false)
        assert.equal(result.fetchedVia, Provider === SelfHostedF95IndexerProvider ? 'self-hosted' : 'checker-cache')
    }
})

test('F95 batches at ten IDs, rejects drift and retains unknown status', async () => {
    const sizes = []
    const provider = new F95CheckerCacheProvider({request: async url => { const ids = new URL(url).searchParams.get('ids').split(','); sizes.push(ids.length); return Object.fromEntries(ids.map(id => [id, 1])) }})
    assert.equal((await provider.checkChanges(Array.from({length: 21}, (_, i) => String(i + 1)))).length, 21)
    assert.deepEqual(sizes, [10, 10, 1])
    assert.throws(() => normalizeThread({name: 'Title', INDEX_ERROR: 'PARSING_FAILED'}, '1', 'test'))
    assert.throws(() => normalizeThread({version: '1'}, '1', 'test'))
    const aliases = ['Old Name',{title:'Another Title'},'OLD NAME',thread.name,'https://example.test/',null]
    for (const values of [aliases,JSON.stringify(aliases)]) {
        assert.deepEqual(normalizeThread({...thread,aliases:values},'1','test').metadata.aliases,
            ['Old Name','Another Title'])
    }
    const unknown = normalizeThread({...thread, status: '999', score: null}, '1', 'test')
    assert.equal(unknown.metadata.status, 'unknown')
    assert.equal(unknown.metadata.statusRaw, '999')
    assert.equal(unknown.metadata.rating.average, null)
    assert.throws(() => createF95Provider({}), {code: 'disabled'})
    assert.throws(() => createF95Provider({F95_PROVIDER: 'self-hosted'}))
})

test('VNDB uses string IDs, preserves rating scale and hides unclassified cover content', async () => {
    let body
    const provider = createVndbProvider(async (_url, options) => { body = JSON.parse(options.body); return {results: [{id: 'v17', title: 'Example', rating: 83.5, votecount: 30, image: {url: 'https://example.test/cover.png', sexual: 1, violence: 0}, developers: [{name: 'Dev'}]}], more: true} })
    const result = await provider.detail('17')
    assert.deepEqual(body.filters, ['id', '=', 'v17'])
    assert.equal(result.metadata.rating.scale, 100)
    assert.equal(result.metadata.image, '')
    assert.equal(result.metadata.developer, 'Dev')
    const search = createVndbProvider(async (_url, options) => {
        const query = JSON.parse(options.body)
        assert.deepEqual(query.filters, ['search', '=', 'Released title'])
        assert.equal(query.sort, 'searchrank')
        for (const field of ['titles.title', 'titles.latin', 'aliases']) assert.ok(query.fields.split(',').includes(field))
        return {results: [{id: 'v17', title: 'Example', alttitle: 'Alternate', titles: [{title: '例', latin: 'Example'}], aliases: ['Alternate', 'Released title']}]}
    })
    assert.deepEqual((await search.search('Released title')).results[0].metadata.aliases, ['Alternate', '例', 'Released title'])
    for (const input of ['studio/dashboard', 'studio/../project', 'https://studio.itch.io/project/devlog']) {
        assert.throws(() => sourceIdentity('ITCHIO', input))
    }
})

test('versions never infer chronological ordering and private state validates boundaries', () => {
    const id = '123456789012345678901234'
    assert.equal(versionComparison({value: '0.9', sourceRecordId: id}, '0.10', id), 'different')
    assert.equal(versionComparison({value: '0.9', sourceRecordId: id, platform: 'Linux'}, '0.9', id), 'unknown')
    assert.equal(versionComparison({value: '0.9', sourceRecordId: id}, '0.9', id), 'same')
    assert.throws(() => libraryPatch({rating: 11}))
    assert.throws(() => libraryPatch({progress: -1}))
    assert.throws(() => libraryPatch({notes: {bad: true}}))
    assert.throws(() => libraryPatch({installedVersion: {value: '1', sourceRecordId: id}}, []))
    assert.deepEqual(libraryPatch({notes: '', personalTags: [' tag ', 'tag']}), {notes: '', personalTags: ['tag']})
})
