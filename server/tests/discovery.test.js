const {test, before, after} = require('node:test')
const assert = require('node:assert/strict')
const mongoose = require('mongoose')
const express = require('express')
const jwt = require('jsonwebtoken')
const {MongoMemoryReplSet} = require('mongodb-memory-server-core')
const {Observation, Import} = require('../models/discovery')
const {Entity, Source, materializeSource} = require('../services/gameCatalog')
const Item = require('../models/mediaListItem')
const service = require('../services/discovery')
const {parseDiscovery, titleKey} = require('../utils/discoveryInput')
const {sourceIdentity} = require('../utils/gameInput')
const user = new mongoose.Types.ObjectId(), other = new mongoose.Types.ObjectId()
let mongo, server, base
process.env.ACCESS_TOKEN_SECRET = 'isolated-discovery-tests'
process.env.F95_PROVIDER = 'disabled'
before(async () => {
    mongo = await MongoMemoryReplSet.create({replSet:{count:1,ip:'127.0.0.1'}})
    await mongoose.connect(mongo.getUri())
    await Promise.all([Observation, Import, Entity, Source, Item].map(m => m.init()))
    const app = express(); app.use('/api/discovery', require('../routes/api/discovery'))
    server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve))
    base = `http://127.0.0.1:${server.address().port}/api/discovery`
})
after(async () => { if (server) await new Promise(resolve => server.close(resolve)); await mongoose.disconnect(); await mongo?.stop() })
async function request(path, method = 'GET', body, as = user) {
    const response = await fetch(base + path, {method, headers: {'Content-Type': 'application/json', ...(as ? {Authorization: `Bearer ${jwt.sign({user: {_id: String(as)}}, process.env.ACCESS_TOKEN_SECRET)}`} : {})}, ...(body ? {body: JSON.stringify(body)} : {})})
    return {status: response.status, body: await response.json()}
}
test('a stale Website form cannot read or preview against a different account after token refresh', async ()=>{
    const headers = {'Content-Type':'application/json','X-OmniList-Owner':String(other),
        Authorization:'Bearer '+jwt.sign({user:{_id:String(user)}},process.env.ACCESS_TOKEN_SECRET)}
    const initial = await Import.countDocuments()
    const response = await fetch(base+'/preview',{method:'POST',headers,body:JSON.stringify({content:[{threadId:'99101'}]})})
    assert.equal(response.status,409)
    assert.equal((await response.json()).code,'account_changed')
    assert.equal(await Import.countDocuments(),initial)
    assert.equal((await fetch(base,{headers})).status,409)
    assert.equal((await fetch(base,{headers:{...headers,'X-OmniList-Owner':String(user)}})).status,200)
})
test('F95 stable IDs collapse renamed, legacy domain, page, fragment, query and www forms; reject spoofed hosts', () => {
    const forms = ['https://f95zone.to/threads/123/', 'https://f95zone.com/threads/old-name.123/page-4#post-42', 'https://www.f95zone.ninja/threads/new-name.123/?x=2', 'http://f95zone.to/threads/123/unread']
    for (const url of forms) assert.equal(sourceIdentity('F95', url).externalId, '123')
    for (const path of ['title-v0.10.00123/page-2', '000123/', '123/unread?next=/threads/456/']) {
        assert.equal(sourceIdentity('F95', 'https://f95zone.to/threads/'+path).externalId, '123')
    }
    for (const path of ['.123/', '12a/', '0/', '000/', 'f%2Fg.123/', 'f%40g.123/', 'f%HH.123/', '123/threads/456/']) {
        assert.throws(()=>sourceIdentity('F95','https://f95zone.to/threads/'+path))
    }
    assert.throws(()=>sourceIdentity('F95','000123')) // Provider fields require already canonical IDs.
    for (const url of ['https://f95zone.to.evil/threads/123/', 'https://x:f@f95zone.to/threads/123/', 'https://f95zone.to/posts/123/', 'https://f95zone.to:444/threads/123/']) assert.throws(() => sourceIdentity('F95', url))
    assert.equal(titleKey('Example-Game-v1.2.3-pc'), titleKey('Example Game [RenPy]'))
})
test('preview validates rows and writes no catalog, observations or personal library', async () => {
    const before = [await Entity.countDocuments(), await Observation.countDocuments(), await Item.countDocuments()]
    const result = await request('/preview', 'POST', {content: [{url: 'https://f95zone.to/threads/hello.500/', title: 'Hello'}, {url: 'https://f95zone.com/threads/renamed.500/'}, {url: 'https://bad.test/threads/1/'}, {path: 'E:\\Games\\Hello-v1.0-pc', title: 'Hello', score: 85, personalTier: 'A'}]})
    assert.equal(result.status, 200); assert.equal(result.body.counts.unique, 2); assert.equal(result.body.counts.duplicateRows, 1); assert.equal(result.body.counts.invalid, 1)
    assert.deepEqual([await Entity.countDocuments(), await Observation.countDocuments(), await Item.countDocuments()], before)
    assert.equal((await request(`/imports/${result.body.id}`, 'GET', null, other)).status, 404)
    assert.equal((await fetch(base)).status, 401)
})
test('repeat/concurrent imports retain duplicate evidence and recover from interrupted checkpoints', async () => {
    const content = [{title: 'Recovery', url: 'https://f95zone.to/threads/recovery.501/'}, {title: 'Recovery renamed', url: 'https://f95zone.ninja/threads/renamed.501/'}, {title: 'Recovery', path: 'E:\\Games\\Recovery-1.0', versions: {owned: '1.0'}, score: 95}]
    const draft = await service.preview(user, content)
    const update = Import.updateOne
    let failed = false
    Import.updateOne = function(...args) { if (!failed) { failed = true; throw new Error('simulated interruption after observation write') } return update.apply(this, args) }
    try { await assert.rejects(service.apply(user, draft.id), /simulated interruption/) } finally { Import.updateOne = update }
    assert.equal(await Observation.countDocuments({user, key: 'F95:501'}), 1)
    await Promise.all([service.apply(user, draft.id), service.apply(user, draft.id)])
    const repeated = await service.preview(user, content)
    assert.equal(String(repeated.id), String(draft.id)); assert.equal(repeated.applied.length, 3)
    const thread = await Observation.findOne({user, key: 'F95:501'}).lean()
    assert.equal(thread.provenance.length, 2)
    assert.equal(await Source.countDocuments({source: 'F95', externalId: '501'}), 1)
    assert.equal(await Entity.countDocuments({_id: thread.entityId}), 1)
    const renamed = await service.preview(user, [{title: 'Recovery renamed', path: 'E:\\Games\\DifferentFolder-v2.0'}])
    assert.equal(renamed.rows[0].candidates[0].threadId, '501')
    assert.equal(renamed.rows[0].candidates[0].confidence, 'review')
})
test('ambiguous titles stay unresolved; manual/rejected decisions and personal fields survive new imports', async () => {
    const draft = await service.preview(user, [
        {title: 'Twin Game', threadId: '601'}, {title: 'Twin Game', threadId: '602'},
        {title: 'TwinGame-1.2.0-pc', path: 'E:\\Local\\TwinGame-1.2.0-pc', score: 85, personalTier: 'A', status: 'playing', versions: {owned: '1.2.0'}},
        {title: 'Twin Game', path: 'F:\\Backup\\TwinGame-v1.1', score: 75},
    ])
    await service.apply(user, draft.id)
    let local = (await service.list(user)).find(r => r.path?.startsWith('E:\\Local'))
    assert.equal(local.decision, 'unresolved'); assert.equal(local.candidates.length, 2)
    const selected = local.candidates[0].entityId, rejected = local.candidates[1].entityId
    await service.reconcile(user, local._id, {action: 'reject', entityId: rejected, revision: local.revision})
    local = (await service.list(user)).find(r => String(r._id) === String(local._id))
    assert.equal(local.candidates.length, 1)
    await service.reconcile(user, local._id, {action: 'match', entityId: selected, revision: local.revision})
    await assert.rejects(service.reconcile(user, local._id, {action: 'state', state: 'ignored', revision: local.revision}), e => e.status === 409)
    await service.promote(user, local._id)
    await Item.updateOne({user, catalogEntityId: selected}, {$set: {rating: 9, notes: 'Keep my notes', status: 'on-hold'}})
    const changed = await service.preview(user, [{title: 'Twin renamed', path: 'e:/local/TwinGame-1.2.0-pc/', threadId: '602', score: 0, status: 'dropped', versions: {owned: '2.0'}}])
    await service.apply(user, changed.id); await service.promote(user, local._id)
    local = (await service.list(user)).find(r => String(r._id) === String(local._id))
    assert.equal(String(local.entityId), selected); assert.equal(local.decision, 'manual'); assert.equal(local.personal.score, 85)
    assert.equal(local.personal.versions.owned, '1.2.0'); assert.equal(local.provenance.length, 2)
    assert.equal(local.library.rating, 9); assert.equal(local.library.notes, 'Keep my notes'); assert.equal(local.library.status, 'on-hold')
    assert.equal((await service.list(user)).filter(r => r.title === 'Twin Game' || r.title.startsWith('TwinGame')).length, 4)
    assert.equal((await service.check(user, local._id)).queued, 0)
    await assert.rejects(service.reconcile(other, local._id, {action: 'match', entityId: selected, revision: local.revision}), e => e.status === 404)
    const response = await request(`/${local._id}`, 'PATCH', {action: 'state', state: 'watchlist', revision: local.revision})
    assert.equal(response.status, 200); assert.equal(response.body.state, 'watchlist')
})
test('local-only generator records preserve raw fields and no confident identity is invented', () => {
    const rows = parseDiscovery({format: 'omnilist.avn-local-import.v1', items: [{id: 'saved', path: 'C:\\Fixtures\\A\\Example_v1.2.3', title: 'Example', score: 85, personalTier: 'A', versions: {owned: '1.2.3'}, lookup: {provider: null, candidates: [{title: 'Example', externalId: '999'}]}}]})
    assert.equal(rows[0].identity, null); assert.equal(rows[0].evidence.record.personalTier, 'A')
    assert.equal(rows[0].evidence.record.lookup.candidates[0].externalId, '999')
})

const browserExport = (records, fields = {}) => ({
    format: 'omnilist.game-discovery', version: 1, exportedAt: '2026-11-24T23:16:57.153Z', records, ...fields,
})
const browserRecord = (id, externalId, fields = {}) => ({
    id: `60e744fe-c2c6-4776-9aca-dddaf611eb${id}`,
    title: 'Fixture title', aliases: ['Fixture alias'],
    sources: [{provider: 'F95', externalId}], discoveredAt: '2026-11-24T23:16:57.135Z', ...fields,
})

test('Browser v1 rejects private or malformed fields without retaining rejected row data', async () => {
    const invalid = [
        browserRecord('01', '701', {url: 'https://example.test/raw-secret'}),
        browserRecord('02', '702', {path: 'C:\\secret\\game'}),
        browserRecord('03', '703', {aliases: ['file:///tmp/secret']}),
        browserRecord('04', 'https://f95zone.to/threads/701/'),
        browserRecord('05', 705),
        browserRecord('06', '706', {title: 'C:/secret/Game'}),
        browserRecord('07', '707', {discoveredAt: '2026-02-31T00:00:00.000Z'}),
        browserRecord('08', '708', {sources: [{provider: 'VNDB', externalId: 'v1'}]}),
        browserRecord('09', '709', {following: true}),
    ]
    const preview = await request('/preview', 'POST', {content: browserExport([...invalid, browserRecord('10', '710')])})
    assert.equal(preview.status, 200)
    assert.equal(preview.body.counts.invalid, invalid.length)
    assert.equal(preview.body.rows.at(-1).identity.externalId, '710')
    assert.doesNotMatch(JSON.stringify(preview.body), /secret|f95zone\.to/)
    const draft = await Import.findById(preview.body.id).lean()
    assert.doesNotMatch(JSON.stringify(draft.rows), /secret|f95zone\.to/)
    assert.equal((await request('/preview', 'POST', {content: browserExport([], {version: 2})})).status, 400)
    assert.equal((await request('/preview', 'POST', {content: browserExport([], {url: 'https://example.test/'})})).status, 400)
})

test('Browser import keeps exact sources separate, preserves older observations and follows only on request', async () => {
    const first = await service.preview(user, [{threadId: '731', title: 'Prior discovery', score: 96, personalTier: 'B'}])
    assert.equal(first.rows[0].proposedScore, 75)
    await service.apply(user, first.id)
    const prior = await Observation.findOne({user, key: 'F95:731'}).lean()
    await service.reconcile(user, prior._id, {action: 'review', reviewed: true, revision: prior.revision})
    await service.promote(user, prior._id)
    await Item.updateOne({user, catalogEntityId: prior.entityId}, {$set: {rating: 8, status: 'on-hold'}})
    const content = browserExport([
        browserRecord('31', '731', {title: 'Repeated title'}),
        browserRecord('32', '731', {title: 'Another title', sources: [{provider: 'F95', externalId: '731'}, {provider: 'F95', externalId: '732'}]}),
    ])
    const preview = await service.preview(user, JSON.stringify(content))
    assert.equal(preview.counts.duplicateRows, 1)
    assert.equal(String(preview.rows[0].exactEntityId), String(prior.entityId))
    assert.equal(preview.rows[2].exactEntityId, null)
    await Promise.all([service.apply(user, preview.id), service.apply(user, preview.id)])
    const replay = await service.preview(user, {...content, exportedAt: '2026-11-25T00:00:00.000Z'})
    assert.equal(String(replay.id), String(preview.id))
    assert.equal(replay.applied.length, 3)
    let records = await service.list(user)
    const previous = records.find(row => row.threadId === '731')
    const browser = records.find(row => row.threadId === '732')
    assert.notEqual(String(browser.entityId), String(previous.entityId))
    assert.equal(previous.review, 'reviewed')
    assert.equal(previous.personal.score, 96)
    assert.equal(previous.provenance.length, 3)
    assert.equal(previous.numericPriority, 80)
    assert.equal(previous.personalStatus, 'on-hold')
    assert.equal(browser.publisherStatus, 'unknown')
    assert.equal(browser.sources[0].currentVersion, null)
    assert.equal(browser.personalStatus, null)
    assert.equal(browser.installation, 'unknown')
    assert.equal(browser.ownership, 'unknown')
    assert.equal(browser.review, 'seen')
    assert.equal(browser.followed, false)
    assert.equal(browser.library, null)
    assert.equal(browser.sources[0].url, undefined)
    assert.equal((await request(`/${browser._id}/follow`, 'POST', {followed: true}, other)).status, 404)
    assert.equal((await request(`/${browser._id}/follow`, 'POST', {followed: 'true'})).status, 400)
    await service.reconcile(user, browser._id, {action: 'review', reviewed: true, revision: browser.revision})
    assert.equal(await Item.exists({user, catalogEntityId: browser.entityId}), null)
    await service.follow(user, browser._id, true)
    await service.follow(user, prior._id, true)
    await service.follow(user, prior._id, false)
    await service.apply(user, preview.id)
    records = await service.list(user)
    const updated = records.find(row => row.threadId === '731')
    assert.equal(updated.library.rating, 8)
    assert.equal(updated.followed, false)
    assert.equal(records.find(row => row.threadId === '732').followed, true)
    assert.equal(await Item.countDocuments({user, catalogEntityId: {$in: [browser.entityId, prior.entityId]}}), 2)
})

test('only comparable installed versions advance update priority and grades remain previews', async () => {
    const result = await service.preview(other, [
        {title: 'Comparable', path: 'C:\\Fixtures\\Comparable 1.2', threadId: '751', versions: {owned: 'v1.2'}, score: 91},
        {title: 'Letter only', threadId: '752', personalTier: 'A'},
    ])
    await service.apply(other, result.id)
    await Source.updateOne({source: 'F95', externalId: '751'}, {$set: {metadata: {status: 'completed', currentVersion: 'v1.10'}}})
    let rows = await service.list(other)
    const installed = rows.find(row => row.threadId === '751')
    assert.equal(installed.sources[0].versionState, 'newer')
    assert.equal(installed.publisherStatus, 'completed')
    assert.equal(installed.personalStatus, null)
    assert.equal(installed.numericPriority, 91)
    assert.equal(rows.find(row => row.threadId === '752').numericPriority, null)
    await service.promote(other, installed._id)
    const source = await Source.findOne({source: 'F95', externalId: '751'}).lean()
    await Item.updateOne({user: other, catalogEntityId: installed.entityId}, {$set: {
        status: 'playing', rating: 5, installedVersion: {value: 'v1.2', sourceRecordId: source._id, channel: 'different'}, savedVersion: {value: 'v1.0'},
    }})
    rows = await service.list(other)
    let row = rows.find(entry => entry.threadId === '751')
    assert.equal(row.numericPriority, 50)
    assert.equal(row.personalStatus, 'playing')
    assert.equal(row.sources[0].versionState, 'unknown')
    assert.equal(row.installedVersion, 'v1.2')
    assert.equal(row.savedVersion, 'v1.0')
    assert.equal(row.sources[0].currentVersion, 'v1.10')
    await service.reconcile(other, row._id, {action: 'ownership', value: 'owned', revision: row.revision})
    row = (await service.list(other)).find(entry => entry.threadId === '751')
    await service.reconcile(other, row._id, {action: 'installation', value: 'not_installed', revision: row.revision})
    row = (await service.list(other)).find(entry => entry.threadId === '751')
    assert.equal(row.ownership, 'owned')
    assert.equal(row.installation, 'not_installed')
    assert.equal(row.personalStatus, 'playing')
    assert.equal(row.sources[0].versionState, 'unknown')
})

test('mixed Browser v1 reviews itch and F95 evidence for one canonical game without merging other projects', async () => {
    const {games, sources} = require('../../shared/companion/v1/fixtures/catalog-resolve.seed.json')
    const data = require('../../shared/companion/v1/fixtures/browser-discovery.mixed.v1.json')
    const {sourceIdentity} = require('../utils/gameInput')
    await Entity.insertMany(games)
    await Source.insertMany(sources.map(({entityId, provider, externalId}) => ({...sourceIdentity(provider, externalId), entityId})))
    const newEvidence = browserRecord('41', 'unused', {title: 'Harbor Lights', sources: [{provider: 'ITCHIO', externalId: 'OTHER-STUDIO/HARBOR-LIGHT'}]})
    const malformed = browserRecord('42', 'unused', {sources: [{provider: 'ITCHIO', externalId: 'https://fixture-studio.itch.io/harbor-light'}]})
    const content = {...data, records: [...data.records, newEvidence, malformed]}
    const preview = await request('/preview', 'POST', {content})
    assert.equal(preview.status, 200)
    assert.deepEqual(preview.body.counts, {records: 4, invalid: 1, duplicateRows: 0, existing: 0, unique: 3, unresolved: 0})
    assert.deepEqual(preview.body.rows.slice(0, 3).map(r => r.exactEntityId), [games[0]._id, games[0]._id, null])
    assert.equal(await Observation.countDocuments({user, key: /932401|harbor-light/}), 0)
    await Promise.all([1, 2].map(() => service.apply(user, preview.body.id)))
    const records = (await service.list(user)).filter(row => /932401|harbor-light/.test(row.key))
    assert.equal(records.length, 3)
    const both = records.filter(row => String(row.entityId) === games[0]._id)
    assert.equal(both.length, 2)
    assert.deepEqual(both.map(row => row.provider).sort(), ['F95', 'ITCHIO'])
    const otherItch = records.find(row => row.providerId === 'other-studio/harbor-light')
    assert.notEqual(String(otherItch.entityId), games[0]._id)
    assert.equal(otherItch.threadId, undefined)
    assert.ok(records.every(row => row.review === 'seen' && !row.followed && row.library === null && row.sources.every(source => source.versionState === 'unknown')))
    assert.doesNotMatch(JSON.stringify(records), /https?:|file:\/\/|\\\\/)
    const replay = await service.preview(user, content)
    assert.equal(String(replay.id), preview.body.id)
    assert.deepEqual(replay.applied, [0, 1, 2])
})
