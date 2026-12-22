const {test, before, after} = require('node:test')
const assert = require('node:assert/strict')
const mongoose = require('mongoose')
const express = require('express')
const jwt = require('jsonwebtoken')
const {once} = require('node:events')
const {MongoMemoryReplSet} = require('mongodb-memory-server-core')
const Item = require('../models/mediaListItem')
const transfer = require('../services/listTransfer')
const {Entity, Source} = require('../services/gameCatalog')
const {parseTransfer} = require('../utils/listTransferFormats')
let mongo, server, base
const user = new mongoose.Types.ObjectId(), other = new mongoose.Types.ObjectId()
process.env.ACCESS_TOKEN_SECRET = 'list-transfer-tests-only'
const file = entries => JSON.stringify({format: 'omnilist-list', version: 1, entries})
const anime = (id, patch = {}) => ({mediaType: 'ANIME', source: 'ANILIST', externalId: String(id), title: `Title ${id}`, status: 'watching', rating: 8, progress: 3, progressTotal: 12, ...patch})
before(async () => {
    mongo = await MongoMemoryReplSet.create({replSet:{count:1, ip:'127.0.0.1'}})
    await mongoose.connect(mongo.getUri())
    await Promise.all([Item, transfer.Draft, transfer.Lock, Entity, Source].map(m => m.init()))
    const app = express(); app.use('/api/list-transfer', require('../routes/api/listTransfer'))
    server = app.listen(0, '127.0.0.1'); await once(server, 'listening')
    base = `http://127.0.0.1:${server.address().port}/api/list-transfer`
})
after(async () => { if (server) await new Promise(r => server.close(r)); await mongoose.disconnect(); if (mongo) await mongo.stop() })
async function request(path, {as = user, method = 'GET', body} = {}) {
    const response = await fetch(base + path, {method, headers: {'Content-Type': 'application/json', ...(as ? {Authorization: `Bearer ${jwt.sign({user: {_id: String(as)}}, process.env.ACCESS_TOKEN_SECRET)}`} : {})}, ...(body ? {body: JSON.stringify(body)} : {})})
    const text = await response.text()
    let result
    try { result = JSON.parse(text) } catch { result = text }
    return {status: response.status, body: result}
}

test('preview, owner authorization, duplicate handling, replay and round-trip export', async () => {
    const initial = await request('/preview', {method: 'POST', body: {format: 'omnilist-json', content: file([anime(1, {notes: 'private', personalTags: ['mine']}), anime(1), anime(2)])}})
    assert.equal(initial.status, 201)
    assert.deepEqual(initial.body.rows.map(r => r.state), ['ready', 'duplicate', 'ready'])
    assert.equal(await Item.countDocuments(), 0)
    const id = initial.body.id
    assert.equal((await request(`/${id}`, {as: other})).status, 404)
    assert.equal((await request(`/${id}/apply`, {as: other, method: 'POST', body: {rows: [1], mode: 'update'}})).status, 404)
    const applied = await request(`/${id}/apply`, {method: 'POST', body: {rows: [1, 3], mode: 'skip'}})
    assert.equal(applied.body.added, 2)
    const replay = await request(`/${id}/apply`, {method: 'POST', body: {rows: [1, 3], mode: 'skip'}})
    assert.deepEqual(replay.body, applied.body)
    assert.equal(await Item.countDocuments(), 2)
    const exported = await request('/export?format=json')
    assert.equal(exported.body.entries[0].notes, 'private')
    assert.equal((await request('/export?format=json', {as: other})).body.entries.length, 0)
    assert.equal((await request('/export', {as: null})).status, 401)
    const next = await transfer.createPreview(user, JSON.stringify(exported.body), 'omnilist-json')
    assert.ok(next.rows.every(r => r.state === 'existing'))
    const csv = await transfer.exportList(user, 'csv')
    assert.equal((await parseTransfer(csv, 'omnilist-csv')).rows[0].entry.notes, 'private')
    assert.equal((await Item.findOne({user})).notes, undefined)
})

test('explicit updates preserve omitted fields and reject edits after preview', async () => {
    const draft = await transfer.createPreview(user, file([anime(1, {rating: 6})]), 'omnilist-json')
    assert.equal(draft.rows[0].state, 'existing')
    const result = await transfer.applyPreview(user, draft.id, [1], 'update')
    assert.equal(result.updated, 1)
    assert.equal((await Item.findOne({user, externalId: '1'}).select('+notes')).notes, 'private')
    const changed = await transfer.createPreview(user, file([anime(1, {rating: 10})]), 'omnilist-json')
    await Item.updateOne({user, externalId: '1'}, {$set: {rating: 7}})
    const conflict = await transfer.applyPreview(user, changed.id, [1], 'update')
    assert.equal(conflict.failed, 1)
    assert.match(conflict.rows[0].message, /changed/)
    assert.equal((await Item.findOne({user, externalId: '1'})).rating, 7)
})

test('MAL mapping is exact, domain-specific and does not use MAL IDs as AniList IDs', async () => {
    const xml = '<myanimelist><anime><series_animedb_id>123</series_animedb_id><series_title>Mapped</series_title><my_status>Completed</my_status></anime><anime><series_animedb_id>456</series_animedb_id><series_title>Unmapped</series_title><my_status>Plan to Watch</my_status></anime></myanimelist>'
    const draft = await transfer.createPreview(user, xml, 'mal-xml')
    assert.ok(draft.rows.every(r => r.state === 'unmatched'))
    assert.ok(draft.rows.every(r => r.canSavePlaceholder))
    const mapped = await transfer.resolveMal(user, draft.id, async (url, request) => {
        assert.equal(url, 'https://graphql.anilist.co')
        assert.deepEqual(JSON.parse(request.body).variables, {ids: [123, 456], type: 'ANIME'})
        return {data: {Page: {media: [{idMal: 123, id: 987}]}}}
    })
    assert.equal(mapped.rows[0].entry.externalId, '987')
    assert.equal(mapped.rows[0].entry.source, 'ANILIST')
    assert.equal(mapped.rows[1].state, 'unmatched')
    const saved = await transfer.applyPreview(user, draft.id, [1], 'skip')
    assert.deepEqual(saved.rows[0].binding.providerRefs.map(ref => [ref.provider,ref.externalId]), [['ANILIST','987'], ['MAL','123']])
    assert.equal(await Item.countDocuments({user, externalId: '123'}), 0)
    assert.equal(await Item.countDocuments({user, externalId: '987'}), 1)
})

test('manual AVN imports create one canonical game and retain contextual versions across JSON/CSV', async () => {
    const entry = {mediaType: 'AVN', source: 'F95', externalId: '294820', title: 'Manual title', status: 'caught-up', progress: 25, notes: 'private game note',
        installedVersion: {value: 'Chapter 2', source: 'F95', externalId: '294820', platform: 'Windows'}}
    const first = await transfer.createPreview(user, file([entry]), 'omnilist-json')
    assert.equal(first.rows[0].state, 'ready')
    assert.equal(await Entity.countDocuments({kind:'GAME'}), 0)
    assert.equal((await transfer.applyPreview(user, first.id, [1], 'skip')).added, 1)
    const game = await Entity.findOne({kind:'GAME'}).lean()
    assert.deepEqual(game.classifications, [])
    assert.equal(game.adult, 'unknown')
    const item = await Item.findOne({user, catalogEntityId: game._id}).select('+notes +installedVersion').lean()
    assert.equal(item.progress, 25)
    assert.equal(item.status, 'caught-up')
    assert.equal(item.progressTotal, 100)
    assert.equal(item.notes, 'private game note')
    const again = await transfer.createPreview(user, file([entry]), 'omnilist-json')
    assert.equal(again.rows[0].state, 'existing')
    assert.equal((await transfer.applyPreview(user, again.id, [1], 'skip')).skipped, 1)
    for (const format of ['json', 'csv']) {
        const output = await transfer.exportList(user, format)
        const roundTrip = await transfer.createPreview(user, output, `omnilist-${format}`)
        assert.ok(roundTrip.rows.every(r => r.state === 'existing'))
        const gameEntry = roundTrip.rows.find(r => r.entry.mediaType === 'GAME').entry
        assert.equal(gameEntry.status, 'caught-up')
        const version = gameEntry.installedVersion
        assert.equal(version.source.source, 'F95')
        assert.equal(version.platform, 'Windows')
        const selected = roundTrip.rows.find(r => r.entry.mediaType === 'GAME').row
        assert.equal((await transfer.applyPreview(user, roundTrip.id, [selected], 'update')).updated, 1)
    }
    assert.equal(await Item.countDocuments({user, catalogEntityId: game._id}), 1)
})

test('foreign identities, expired previews, and invalid selections cannot write', async () => {
    const draft = await transfer.createPreview(user, file([anime(55)]), 'omnilist-json')
    await assert.rejects(transfer.applyPreview(user, draft.id, [1, 1], 'skip'))
    await assert.rejects(transfer.applyPreview(user, draft.id, [99], 'skip'))
    await transfer.Draft.updateOne({_id: draft.id}, {$set: {expiresAt: new Date(0)}})
    await assert.rejects(transfer.applyPreview(user, draft.id, [1], 'skip'), /expired/)
    const invalid = await transfer.createPreview(user, file([anime(55, {source: 'TMDB'})]), 'omnilist-json')
    assert.equal(invalid.rows[0].state, 'invalid')
    assert.equal(await Item.countDocuments({externalId: '55'}), 0)
})

test('unmapped MAL IDs do not block later batches', async () => {
    const entries = Array.from({length: 51}, (_, i) => `<anime><series_animedb_id>${1000 + i}</series_animedb_id><series_title>Batch ${i}</series_title><my_status>Plan to Watch</my_status></anime>`).join('')
    const draft = await transfer.createPreview(user, `<myanimelist>${entries}</myanimelist>`, 'mal-xml')
    await mongoose.connection.collection('gameProviderBudgets').updateMany({}, {$set: {nextAt: new Date(0)}})
    const first = await transfer.resolveMal(user, draft.id, async () => ({data: {Page: {media: [], pageInfo: {hasNextPage: false}}}}))
    assert.equal(first.rows.filter(r => r.malAttempted).length, 50)
    await mongoose.connection.collection('gameProviderBudgets').updateMany({}, {$set: {nextAt: new Date(0)}})
    const second = await transfer.resolveMal(user, draft.id, async (url, request) => {
        assert.deepEqual(JSON.parse(request.body).variables.ids, [1050])
        return {data: {Page: {media: [{idMal: 1050, id: 2050}], pageInfo: {hasNextPage: false}}}}
    })
    assert.equal(second.rows[50].entry.externalId, '2050')
    assert.equal(second.rows[50].state, 'ready')
    assert.equal(second.rows.filter(r => r.state === 'unmatched').length, 50)
})
