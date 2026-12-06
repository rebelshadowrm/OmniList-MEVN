const {test} = require('node:test')
const assert = require('node:assert/strict')
const {randomUUID} = require('node:crypto')
const {once} = require('node:events')
const express = require('express')
const jwt = require('jsonwebtoken')
const mongoose = require('mongoose')
const Item = require('../models/mediaListItem')

test('adding a book keeps its text ID and numeric media IDs still work', async t => {
    const previousSecret = process.env.ACCESS_TOKEN_SECRET
    const secret = process.env.ACCESS_TOKEN_SECRET = randomUUID()
    t.after(() => {
        if (previousSecret === undefined) delete process.env.ACCESS_TOKEN_SECRET
        else process.env.ACCESS_TOKEN_SECRET = previousSecret
    })
    const user = String(new mongoose.Types.ObjectId())
    const token = jwt.sign({user: {_id: user}}, secret)
    t.mock.method(Item, 'find', async () => [])
    t.mock.method(Item, 'create', async fields => {
        const record = new Item(fields)
        await record.validate()
        record.populate = async () => record
        return record
    })

    const app = express()
    app.use(express.json())
    app.use('/api/media-list', require('../routes/api/mediaList'))
    app.use((error, req, res, next) => res.sendStatus(500))
    const server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => new Promise(resolve => {
        server.close(resolve)
        server.closeAllConnections()
    }))
    const list = 'http://127.0.0.1:' + server.address().port + '/api/media-list'
    async function add(mediaType, source, id) {
        const response = await fetch(list, {
            method: 'POST',
            headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + token},
            body: JSON.stringify({user, mediaType, source, mediaId: id, title: 'Synthetic list entry'}),
        })
        assert.equal(response.status, 201, mediaType)
        return response.json()
    }

    const book = await add('BOOK', 'OPENLIBRARY', 'OL90001W')
    assert.equal(book.externalId, 'OL90001W')
    assert.equal(book.entityRef.key, 'OPENLIBRARY:BOOK:OL90001W')
    assert.equal(book.mediaId, undefined)

    const anime = await add('ANIME', 'ANILIST', '90001')
    assert.equal(anime.mediaId, 90001)
    assert.equal(anime.animeId, 90001)
    assert.equal(anime.externalId, '90001')
})
