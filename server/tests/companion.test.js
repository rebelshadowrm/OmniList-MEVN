const {test, before, after} = require('node:test')
const assert = require('node:assert/strict')
const {once} = require('node:events')
const {randomUUID} = require('node:crypto')
const express = require('express')
const mongoose = require('mongoose')
const {MongoMemoryReplSet} = require('mongodb-memory-server-core')
const User = require('../models/user/user')
const Item = require('../models/mediaListItem')
const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const companion = require('../models/companion')
const {materializeSource} = require('../services/gameCatalog')
const {sourceIdentity} = require('../utils/gameInput')
const {guardedTarget} = require('../database')
const publishedImport = require('../../shared/companion/v1/fixtures/import.request.json')
const catalogSeed = require('../../shared/companion/v1/fixtures/catalog-resolve.seed.json')
const catalogRequest = require('../../shared/companion/v1/fixtures/catalog-resolve.request.json')
const catalogResponse = require('../../shared/companion/v1/fixtures/catalog-resolve.response.json')

const prefix = '/api/companion/v1'
let replica, server, base, alice, bob, admin
process.env.ACCESS_TOKEN_SECRET = 'disposable-companion-access'
process.env.REFRESH_TOKEN_SECRET = 'disposable-companion-refresh'
delete process.env.OMNILIST_ENV

async function request(path, {as, method = 'GET', body, requestKey, headers = {}} = {}) {
    const res = await fetch(base + path, {
        method, headers: {'Content-Type': 'application/json',
            ...(as && {Authorization: 'Bearer ' + as.accessToken}), ...(requestKey && {'Idempotency-Key': requestKey}), ...headers},
        body: body === undefined ? undefined : JSON.stringify(body),
    })
    const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text()
    return {status: res.status, data, headers: res.headers}
}
const get = (path, as) => request(prefix + path, {as})
const post = (path, as, body, requestKey = randomUUID()) => request(prefix + path, {as, method: 'POST', body, requestKey})

async function register(name, elevated = false) {
    const email = name + '@example.test'
    const password = 'test-only-password'
    const created = await request('/api/register', {method: 'POST', body: {email, password}})
    assert.equal(created.status, 201)
    assert.equal(created.data.password, undefined)
    if (elevated) await User.updateOne({_id: created.data._id}, {$set: {role: 'ADMIN'}})
    const login = await request('/api/login', {method: 'POST', body: {email, password}})
    assert.equal(login.status, 200)
    return login.data
}

before(async () => {
    replica = await MongoMemoryReplSet.create({replSet: {count: 1, dbName: 'omnilist_companion_test'}})
    await mongoose.connect(replica.getUri())
    await Promise.all([User, Item, Entity, Source, ...Object.values(companion)].map(Model => Model.init()))
    const app = express()
    app.use(prefix, require('../routes/api/companion'))
    app.use('/api/companion/catalog', require('../routes/api/catalogResolve'))
    app.use(express.json())
    for (const name of ['login', 'auth', 'refresh', 'register', 'user', 'mediaList', 'gameLibrary']) {
        const path = {mediaList: 'media-list', gameLibrary: 'library'}[name] ?? name
        app.use('/api/' + path, require('../routes/api/' + name))
    }
    app.use('/api/catalog', require('../routes/api/games').router)
    app.use('/api/reviews', require('../routes/api/reviews'))
    app.use('/api/discussions', require('../routes/api/discussions'))
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    base = 'http://127.0.0.1:' + server.address().port
    alice = await register('alice')
    bob = await register('bob')
    admin = await register('admin', true)
})

after(async () => {
    if (server) await new Promise(resolve => server.close(resolve))
    await mongoose.disconnect()
    await replica?.stop()
})

test('bounded catalog resolution reads provider evidence and ranks ambiguous titles without writes', async () => {
    await Entity.insertMany(catalogSeed.games)
    await Source.insertMany(catalogSeed.sources.map(({entityId, provider, externalId}) => ({...sourceIdentity(provider, externalId), entityId})))
    const resolve = (body, as = alice) => request('/api/companion/catalog/resolve', {method: 'POST', body, as})
    assert.equal((await resolve(catalogRequest, null)).status, 401)
    const counts = () => Promise.all([Entity, Source, Item, ...Object.values(companion)].map(Model => Model.countDocuments()))
    const before = await counts()
    const result = await resolve(catalogRequest)
    assert.equal(result.status, 200, JSON.stringify(result.data))
    assert.equal(result.headers.get('cache-control'), 'private, no-store')
    assert.deepEqual(result.data, catalogResponse)
    assert.deepEqual((await resolve(catalogRequest)).data, catalogResponse)
    for (const items of [[], Array.from({length: 26}, (_, i) => ({key: `limit-${i}`, title: 'Example'})),
        [{key: 'missing', provider: 'F95'}], [{key: 'invalid', provider: 'ITCHIO', providerId: 'https://fixture-studio.itch.io/harbor-light'}],
        [{key: 'invalid', provider: 'ITCHIO', providerId: 'fixture-studio/dashboard'}],
        [{key: 'invalid', title: 'C:\\synthetic\\save'}], [{key: 'invalid', title: 'Example', path: 'discarded'}],
        [{key: 'same', title: 'Example'}, {key: 'same', title: 'Example'}],
    ]) assert.equal((await resolve({items})).status, 400)
    assert.equal((await resolve({items: [{key: 'oversize', title: 'x'.repeat(25_000)}]})).status, 413)
    assert.deepEqual(await counts(), before)

    const fixtureMedia = {kind: 'GAME', title: 'First-party fixture', developer: 'Fixture Studio', shared: true}
    const operation = {type: 'identity', media: fixtureMedia, baseRevision: 0}
    assert.equal((await post('/mutations', alice, operation)).status, 403)
    const retryKey = randomUUID()
    const created = await post('/mutations', admin, operation, retryKey)
    assert.equal(created.status, 200, JSON.stringify(created.data))
    assert.deepEqual((await post('/mutations', admin, operation, retryKey)).data, created.data)
    const createdId = created.data.results[0].id
    assert.deepEqual((await get(`/catalog/public/${createdId}`)).data.externalRefs, [])
    const attached = await request(`/api/catalog/games/${createdId}/sources`, {as: admin, method: 'POST', body: {source: 'ITCHIO', externalId: 'fixture-studio/first-party'}})
    assert.equal(attached.status, 201, JSON.stringify(attached.data))
    assert.deepEqual((await resolve({items: [{key: 'curated', provider: 'itch', providerId: 'FIXTURE-STUDIO/FIRST-PARTY'}]})).data.items,
        [{key: 'curated', state: 'exact', omniListId: createdId}])

    const privateTitle = 'Private resolver fixture'
    assert.equal((await post('/mutations', alice, {type: 'identity', baseRevision: 0, media: {
        kind: 'VN', title: privateTitle, localKey: 'resolver-private', externalRefs: [{provider: 'F95', domain: 'GAME', externalId: '932402'}],
    }})).status, 200)
    const items = [{key: 'hidden', title: privateTitle}, {key: 'conflicting', provider: 'F95', providerId: '932402'}]
    assert.deepEqual((await resolve({items}, bob)).data.items.map(row => row.state), ['unmatched', 'unmatched'])
    const source = await materializeSource(sourceIdentity('F95', '932402'), null, admin.user._id)
    const conflict = (await resolve({items})).data.items[1]
    assert.equal(conflict.state, 'candidates')
    assert.equal(conflict.omniListId, undefined)
    assert.deepEqual(conflict.candidates.map(row => row.reasons), [['provider_conflict'], ['provider_conflict']])
    assert.deepEqual((await resolve({items}, bob)).data.items[1], {key: 'conflicting', state: 'exact', omniListId: String(source)})
})

test('legacy website items migrate additively, retain their IDs and sync subsequent website edits', async () => {
    const raw = await Item.collection.insertOne({
        user: new mongoose.Types.ObjectId(alice.user._id), animeId: 123, title: 'Legacy anime', status: 'watching', progress: 5, rating: 8,
    })
    const initial = await get('/sync', alice)
    assert.equal(initial.status, 200, JSON.stringify(initial.data))
    const tracking = initial.data.changes.find(change => change.type === 'tracking')
    assert.equal(tracking.id, String(raw.insertedId))
    assert.equal(tracking.value.progress, 5)
    assert.equal(tracking.value.legacy, true)
    assert.deepEqual(tracking.value.media.externalRefs, [{provider: 'ANILIST', domain: 'ANIME', externalId: '123'}])
    const importRow = {media: {id: tracking.value.media.id}, baseRevision: tracking.revision, patch: {progress: 7}}
    const guarded = await post('/imports', alice, {existing: 'conflict', rows: [importRow]})
    assert.equal(guarded.status, 409)
    assert.equal(guarded.data.code, 'legacy_tracking_read_only')
    const skipped = await post('/imports', alice, {existing: 'skip', rows: [{...importRow, baseRevision: 0}]})
    assert.equal(skipped.status, 200)
    assert.equal(skipped.data.results[0].skipped, true)
    const edit = await request('/api/media-list/' + alice.user._id + '/123', {as: alice, method: 'PUT', body: {progress: 6}})
    assert.equal(edit.status, 200)
    const delta = await get('/sync?after=' + initial.data.cursor, alice)
    assert.equal(delta.data.changes[0].value.progress, 6)
    assert.equal(delta.data.changes[0].value.media.id, tracking.value.media.id)
    const stale = await post('/mutations', alice, {type: 'tracking', id: tracking.id, baseRevision: tracking.revision, patch: {progress: 7}})
    assert.equal(stale.status, 409)
    assert.equal(stale.data.code, 'revision_conflict')
    const current = await post('/mutations', alice, {type: 'tracking', id: tracking.id, baseRevision: delta.data.changes[0].revision, patch: {progress: 7}})
    assert.equal(current.status, 409)
    assert.equal(current.data.code, 'legacy_tracking_read_only')
    assert.equal((await get('/sync?after=' + delta.data.cursor, alice)).data.changes.length, 0)
})

test('imports are atomic and idempotent, including when a retry races the first request', async () => {
    const body = {rows: [publishedImport.rows[0]]}
    const key = randomUUID()
    const results = await Promise.all([post('/imports', alice, body, key), post('/imports', alice, body, key)])
    assert.equal(results[0].status, 200, JSON.stringify(results[0].data))
    assert.deepEqual(results[1].data, results[0].data)
    const changed = await post('/imports', alice, {existing: 'skip', ...body}, key)
    assert.equal(changed.data.code, 'idempotency_conflict')
    const duplicate = await post('/imports', alice, {rows: [
        {media: {kind: 'MANHUA', title: 'Rolled back', localKey: 'rolled-back'}, baseRevision: 0},
        ...body.rows,
    ]})
    assert.equal(duplicate.data.code, 'revision_conflict')
    assert.equal((await post('/catalog/match', alice, {localKey: 'rolled-back'})).data.outcome, 'unmatched')
    const match = await post('/catalog/match', alice, {title: '달의 정원', kind: 'MANHWA'})
    assert.equal(match.data.outcome, 'candidates')
    const media = match.data.matches[0]
    const record = results[0].data.results[0]
    const foreign = await get('/catalog/identities/' + media.id, bob)
    assert.equal(foreign.status, 404)
    assert.equal((await get('/catalog/public/' + media.id)).status, 404)
    assert.equal(foreign.headers.get('cache-control'), 'private, no-store')
    assert.equal((await post('/mutations', bob, {type: 'tracking', id: record.id, baseRevision: record.revision, patch: {status: 'completed'}})).status, 404)
    const legacyProfile = await request('/api/media-list/' + alice.user._id, {as: bob})
    assert.equal(legacyProfile.data.some(row => row._id === record.id), false)
    assert.doesNotMatch(JSON.stringify(await get('/export', bob)), /Moon Garden|view=resume/)
    assert.match(JSON.stringify((await get('/export', alice)).data), /view=resume/)
    const download = await request(prefix + '/export', {headers: {Cookie: 'refresh_token=' + alice.refreshToken, 'Sec-Fetch-Site': 'same-origin'}})
    assert.equal(download.status, 200)
    assert.match(download.headers.get('content-disposition'), /attachment.*omnilist-companion-v1\.json/)
    assert.match(JSON.stringify(download.data), /view=resume/)
    assert.equal((await request(prefix + '/export', {headers: {Cookie: 'refresh_token=' + alice.refreshToken, 'Sec-Fetch-Site': 'cross-site'}})).status, 403)
})

test('shared catalog keeps public publication metadata separate and resolves existing game sources', async () => {
    const gameId = await materializeSource(sourceIdentity('VNDB', 'v110'), {metadata: {title: 'Fixture game'}}, admin.user._id)
    const matched = await post('/catalog/match', alice, {externalRefs: [{provider: 'VNDB', domain: 'VN', externalId: 'v110'}]})
    assert.equal(matched.data.matches[0].id, String(gameId))
    const shared = {type: 'identity', baseRevision: 0, media: {kind: 'WEBCOMIC', title: 'Publisher fixture', shared: true,
        externalRefs: [{provider: 'WEBTOON', domain: 'WEBCOMIC', externalId: 's1'}, {provider: 'MAL', domain: 'MANGA', externalId: '7'}],
        publication: {status: 'hiatus', hiatuses: [{startDate: '2026-05-01'}],
            officialSources: [{label: 'Publisher', url: 'https://publisher.example.test/title'}]}}}
    assert.equal((await post('/mutations', alice, shared)).status, 403)
    const created = await post('/mutations', admin, shared)
    assert.equal(created.status, 200, JSON.stringify(created.data))
    const mediaId = created.data.results[0].id
    const imported = await post('/imports', alice, {rows: [
        {media: {id: mediaId}, baseRevision: 0, patch: {status: 'completed', monitoring: {releases: true, versions: false}}},
        {media: {id: String(gameId)}, baseRevision: 0, patch: {status: 'playing', lastPlayedVersion: {value: '1.2'}, lastSavedVersion: {value: '1.1'}}},
    ]})
    assert.equal(imported.status, 200, JSON.stringify(imported.data))
    const library = await request('/api/library/games/' + gameId, {as: alice})
    assert.equal(library.data.playedVersion.value, '1.2')
    assert.equal(library.data.savedVersion.value, '1.1')
    assert.equal((await request('/api/library/games/' + gameId, {as: bob})).data, null)
    assert.equal((await request('/api/catalog/games/' + mediaId)).status, 404)
    const exported = (await get('/export', alice)).data
    assert.deepEqual(exported.tracking.find(row => row.value.media.id === String(gameId)).value.lastSavedVersion, {value: '1.1'})
    const tracking = exported.tracking.find(row => row.value.media.id === mediaId).value
    assert.equal(tracking.status, 'completed')
    assert.equal(tracking.media.publication.status, 'hiatus')
    assert.equal(tracking.media.publication.officialSources[0].label, 'Publisher')
    assert.equal((await post('/catalog/match', bob, {externalRefs: [shared.media.externalRefs[1]]})).data.matches[0].id, mediaId)
    const publicResult = await get('/catalog/public/' + mediaId)
    assert.equal(publicResult.status, 200)
    assert.equal(publicResult.data.publication.officialSources[0].label, 'Publisher')
    assert.equal(publicResult.data.readingSources, undefined)
})

test('an explicit relink resolves competing references while retaining the tracking ID and progress', async () => {
    const ref = {provider: 'MAL', domain: 'MANGA', externalId: '88324'}
    const first = await post('/imports', bob, {rows: [
        {media: {kind: 'MANHUA', title: 'Garden Almanac', externalRefs: [ref]}, baseRevision: 0, patch: {completedChapter: '8'}},
    ]})
    assert.equal(first.status, 200)
    const resource = first.data.results[0]
    const provisional = (await post('/catalog/match', bob, {externalRefs: [ref]})).data.matches[0]
    const adminCreate = await post('/mutations', admin, {type: 'identity', baseRevision: 0,
        media: {kind: 'MANHUA', title: 'Garden Almanac', shared: true, externalRefs: [ref]}})
    const target = adminCreate.data.results[0].id
    assert.notEqual(target, provisional.id)
    const match = await post('/catalog/match', bob, {externalRefs: [ref]})
    assert.equal(match.data.outcome, 'conflict')
    const relink = await post('/mutations', bob, {type: 'tracking', id: resource.id, baseRevision: resource.revision, mediaId: target})
    assert.equal(relink.status, 200, JSON.stringify(relink.data))
    const updated = (await get('/sync?after=' + resource.revision, bob)).data.changes.find(change => change.id === resource.id)
    assert.equal(updated.value.media.id, target)
    assert.equal(updated.value.completedChapter, '8')
})

test('collections use revision checks and tombstones survive pagination', async () => {
    const create = await post('/mutations', alice, {type: 'collection', baseRevision: 0, patch: {name: 'Favorites', mediaIds: []}})
    const collection = create.data.results[0]
    const op = {type: 'collection', id: collection.id, baseRevision: collection.revision, delete: true}
    assert.equal((await post('/mutations', bob, op)).status, 404)
    assert.equal((await post('/mutations', alice, op)).status, 200)
    let cursor = 0, more = true, found = false
    while (more) {
        const page = (await get('/sync?limit=1&after=' + cursor, alice)).data
        assert.ok(page.cursor > cursor)
        cursor = page.cursor
        more = page.hasMore
        if (page.changes[0]?.id === collection.id) {
            assert.equal(page.changes[0].deleted, true)
            assert.equal(page.changes[0].value, null)
            found = true
        }
    }
    assert.ok(found)
})

test('legacy public threads sanitize accounts and verify authorship without breaking reports', async () => {
    for (const kind of ['review', 'discussion']) {
        const endpoint = '/api/' + kind + 's'
        const postResult = await request(endpoint, {as: alice, method: 'POST', body: {
            user: bob.user._id, title: 'Fixture', subject: 'Fixture anime', subjectId: 123, body: 'First impression',
        }})
        assert.equal(postResult.status, 201)
        assert.equal(postResult.data.user._id, alice.user._id)
        assert.equal(postResult.data.user.email, undefined)
        const threadId = postResult.data._id
        assert.equal((await request(endpoint + '/' + threadId, {as: bob, method: 'PUT', body: {body: 'Forged'}})).status, 404)
        assert.equal((await request(endpoint + '/' + threadId, {as: bob, method: 'PUT', body: {flagged: true}})).status, 200)
        assert.equal((await request(endpoint + '/' + threadId, {as: bob, method: 'DELETE'})).status, 404)
        const parent = {[kind + 'Id']: threadId}
        const added = await request(endpoint + '/comment/add', {as: bob, method: 'POST', body: {...parent, userId: alice.user._id, comment: 'Reply'}})
        assert.equal(added.status, 201)
        assert.equal(added.data.comments[0].comment.user._id, bob.user._id)
        assert.equal(added.data.comments[0].comment.user.email, undefined)
        const comment = {...parent, commentId: added.data.comments[0]._id}
        assert.equal((await request(endpoint + '/comment/update', {as: alice, method: 'PUT', body: {...comment, comment: 'Forged'}})).status, 404)
        assert.equal((await request(endpoint + '/comment/delete', {as: bob, method: 'DELETE', body: comment})).status, 204)
    }
})

test('account responses exclude hashes and stale or foreign credentials cannot manage tracking', async () => {
    assert.equal((await get('/export')).status, 401)
    assert.equal((await get('/export', {accessToken: alice.refreshToken})).status, 403)
    const publicProfile = await request('/api/user/' + alice.user._id + '?includeAdult=true', {as: bob})
    assert.equal(publicProfile.data.email, undefined)
    assert.equal(publicProfile.data.password, undefined)
    assert.equal((await request('/api/user/' + alice.user._id, {as: bob, method: 'PUT', body: {firstName: 'Wrong'}})).status, 403)
    const session = await request('/api/auth/session', {as: alice})
    assert.equal(session.data.user.password, undefined)
    const webLogin = await request('/api/login', {method: 'POST', headers: {'X-OmniList-Session': 'cookie'},
        body: {email: alice.user.email, password: 'test-only-password'}})
    assert.equal(webLogin.status, 200)
    assert.equal(webLogin.data.refreshToken, undefined)
    assert.match(webLogin.headers.get('set-cookie'), /HttpOnly/)
    const injection = await request('/api/login', {method: 'POST', body: {email: {$ne: null}, password: 'wrong'}})
    assert.equal(injection.status, 400)
    await User.updateOne({_id: alice.user._id}, {$inc: {sessionVersion: 1}})
    assert.equal((await get('/export', alice)).status, 403)
    assert.equal((await request('/api/refresh', {method: 'POST', body: {refreshToken: alice.refreshToken}})).status, 403)
})

test('development targets reject the personal database and personal mode rejects a different database', () => {
    assert.throws(() => guardedTarget('mongodb://127.0.0.1:27183/%6Fmnilist_personal', {}), /isolated launcher/)
    assert.throws(() => guardedTarget('mongodb://127.0.0.1:27017/omnilist_test', {OMNILIST_ENV: 'personal'}), /isolated launcher/)
    assert.throws(() => guardedTarget('mongodb://127.0.0.1:27183/omnilist_personal', {OMNILIST_ENV: 'personal'}), /Invalid isolated/)
})
