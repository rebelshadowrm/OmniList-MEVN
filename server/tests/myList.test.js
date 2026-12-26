const assert = require('node:assert/strict')
const {test} = require('node:test')
const {once, EventEmitter} = require('node:events')
const https = require('node:https')
const express = require('express')
const {withSite} = require('./fixtures/recoverySite.cjs')
const Item = require('../models/mediaListItem')
const Entity = require('../models/catalogEntity')
const {canonicalEntityRef} = require('../utils/entityRef')

test('My List resolves imported identities for the owner without exposing private tracking', () =>
    withSite(async ({send, account}) => {
        const {owner, website} = await account('list-owner')
        const visitor = await account('list-visitor')
        const shared = await Entity.create({kind:'ANIME', title:'Shared edition'})
        const provisional = await Entity.create({kind:'ANIME', title:'Unpublished', provisionalOwner:owner})
        const game = await Entity.create({kind:'GAME', title:'Shared game', adult:'non-adult'})
        const row = (title, domain, provider, externalId, fields = {}) => ({
            user:owner, title, mediaType:domain, source:provider, externalId,
            entityRef:canonicalEntityRef({domain, provider, externalId}), companionPrivate:true, ...fields,
        })
        await Item.insertMany([
            row('Private manga', 'MANGA', 'ANILIST', '41', {rating:8.5}),
            row('Imported anime', 'ANIME', 'OMNILIST', shared.id, {mediaIdentityId:shared._id}),
            row('Unpublished', 'ANIME', 'OMNILIST', provisional.id, {mediaIdentityId:provisional._id}),
            row('Other source', 'MANGA', 'KITSU', '41'),
            row('Invalid', 'ANIME', 'ANILIST', '2147483648'),
            row('Private game', 'GAME', 'OMNILIST', game.id, {catalogEntityId:game._id}),
            row('Shared tracking', 'ANIME', 'ANILIST', '41', {companionPrivate:false}),
        ])
        const path = '/api/profile/list-owner'
        const mine = await send(path, website)
        const byTitle = new Map(mine.rows.map(item => [item.title, item]))
        assert.equal(mine.isOwner, true)
        assert.equal(byTitle.size, 7)
        const manga = byTitle.get('Private manga')
        assert.equal(manga.aniListId, '41')
        assert.equal(manga.rating, 8.5)
        assert.equal(manga.editable, false)
        assert.equal(manga.externalId, undefined)
        assert.equal(byTitle.get('Private game').externalId, game.id)
        assert.equal(byTitle.get('Private game').editable, false)
        assert.equal(byTitle.get('Imported anime').workId, shared.id)
        assert.equal((await send('/api/catalog/works/' + shared.id)).title, 'Shared edition')
        const partial = await Entity.create({kind:'MANHWA', title:'One Permanent Title',
            aliases:[{title:'Old Name'}],workState:'details-under-review',
            publication:{editionDetails:{description:'Preserved synopsis'}}})
        const [result] = await send('/api/catalog/manga/search?search=Old%20Name')
        assert.equal(result.workId,partial.id)
        assert.equal(result.source,'OMNILIST')
        const detail = await send('/api/catalog/manga/'+partial.id+'?detail=full')
        assert.deepEqual(detail,result)
        assert.equal(detail.description,'Preserved synopsis')
        assert.equal(detail.title.english,partial.title)
        const trackingPath='/api/work-tracking/'+partial.id
        const {binding}=await send(trackingPath,visitor.website,{baseRevision:0,
            patch:{status:'reading',completedChapter:'7',resumeChapter:'8'}},200,undefined,'PUT')
        assert.equal(binding.mediaId,partial.id)
        assert.equal((await send(trackingPath,visitor.website)).binding.tracking.completedChapter,'7')
        assert.deepEqual(await send('/api/catalog/manga/'+partial.id),detail)
        const review=await send('/api/reviews',visitor.website,{subject:partial.title,title:'A review',
            body:'A series to follow.',source:'OMNILIST',mediaType:'MANGA',sourceId:partial.id},201)
        assert.equal((await send('/api/reviews/media/MANGA/'+partial.id))[0]._id,review._id)
        await send('/api/catalog/anime/'+partial.id,null,undefined,404)
        await send('/api/catalog/anime/'+provisional.id,null,undefined,404)
        assert.equal(byTitle.get('Unpublished').workId, undefined)
        assert.equal(byTitle.get('Other source').aniListId, undefined)
        assert.equal(byTitle.get('Invalid').aniListId, undefined)
        assert.equal(byTitle.get('Shared tracking').editable, true)
        for (const token of [null, visitor.website]) {
            const profile = await send(path, token)
            assert.equal(profile.isOwner, false)
            assert.deepEqual(profile.rows.map(item => item.title), ['Shared tracking'])
            assert.equal(profile.rows[0].aniListId, '41')
            assert.equal(profile.rows[0].editable, undefined)
        }
    }))

test('only full AniList pages enrich saved facts and subsequent reads reuse durable detail', async t => withSite(async () => {
    const catalog = require('../services/companionCatalog')
    const work = {id:'1234567890abcdef12345678', kind:'MANGA', title:'Saved', aliases:[{title:'Alias'}]}
    const snapshot = {description:'Saved description', progressTotal:12, genres:['Drama'], format:'MANGA'}
    t.mock.method(catalog, 'exact', async () => [{snapshot, workState:'identified'}])
    t.mock.method(catalog, 'serialize', async () => work)
    let lookups = 0
    t.mock.method(https, 'request', (url, options, callback) => {
        const request = new EventEmitter()
        request.write = () => {}
        request.end = () => {
            lookups++
            if (lookups === 3) return request.emit('error', new Error('Offline'))
            const reply = new EventEmitter()
            reply.statusCode = 200
            callback(reply)
            const Media = {id:lookups === 1 ? 41 : 42, title:{romaji:'Live'}, source:'NOVEL',
                synonyms:['Alias','Another'], volumes:3, staff:{edges:[{node:{id:9}}]}}
            reply.emit('data', JSON.stringify({data:{Media}}))
            reply.emit('end')
        }
        return request
    })
    const app = express()
    app.use(require('../routes/api/catalog'))
    const server = app.listen(0, '127.0.0.1')
    t.after(() => server.close())
    await once(server, 'listening')
    const url = 'http://127.0.0.1:' + server.address().port + '/manga/41'
    const read = async (query = '') => {
        const response = await fetch(url + query)
        assert.equal(response.status, 200)
        return response.json()
    }
    const saved = await read()
    assert.equal(lookups, 0)
    const full = await read('?detail=full')
    assert.equal(full.workId, work.id)
    assert.equal(full.workState, 'identified')
    assert.equal(full.title.english, 'Live')
    assert.equal(full.sourceMaterial, 'NOVEL')
    assert.equal(full.staff.edges[0].node.profilePath, '/person/anilist/9')
    assert.deepEqual(full.synonyms, ['Alias','Another'])
    assert.deepEqual(full.genres, ['Drama'])
    assert.equal(full.description, snapshot.description)
    assert.equal(full.progressTotal, 12)
    assert.equal(full.volumes, 3)
    assert.equal(saved.staff,undefined)
    assert.deepEqual(await read('?detail=full'), full)
    assert.deepEqual(await read(), full)
    assert.equal(lookups, 1)
}))
