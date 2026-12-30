const {test, before, after} = require('node:test')
const assert = require('node:assert/strict')
const mongoose = require('mongoose')
const express = require('express')
const jwt = require('jsonwebtoken')
const {MongoMemoryServer} = require('mongodb-memory-server-core')
const {once} = require('node:events')
const {Entity, Source, Job, materializeSource, gameDetail, enqueueRefresh, attachSource, snapshotPatch} = require('../services/gameCatalog')
const {runRefreshJob} = require('../services/gameRefresh')
const {sourceIdentity} = require('../utils/gameInput')
const Item = require('../models/mediaListItem')
const User = require('../models/user/user')
let mongo, server, base, upstream, upstreamBase, upstreamFailure = false
const user = new mongoose.Types.ObjectId(), other = new mongoose.Types.ObjectId(), admin = new mongoose.Types.ObjectId()
const snapshot = {metadata: {title: 'Shared game', description: 'Saved description', currentVersion: 'Chapter 2'}, fetchedVia: 'fixture', schemaVersion: 1}
process.env.ACCESS_TOKEN_SECRET = 'game-tests-only-secret'
process.env.F95_PROVIDER = 'disabled'
const token = id => jwt.sign({user: {_id: String(id)}}, process.env.ACCESS_TOKEN_SECRET)
async function request(path, {as = user, method = 'GET', body} = {}) {
    const res = await fetch(base + path, {method, headers: {'Content-Type': 'application/json', ...(as ? {Authorization: `Bearer ${token(as)}`} : {})}, ...(body === undefined ? {} : {body: JSON.stringify(body)})})
    return {status: res.status, body: res.status === 204 ? null : await res.json()}
}
before(async () => {
    mongo = await MongoMemoryServer.create()
    await mongoose.connect(mongo.getUri())
    await Promise.all([Entity.init(), Source.init(), Job.init(), Item.init(), User.init()])
    await User.collection.insertMany([
        {_id: user, userName: 'game-user', email: 'game@example.test', role: 'USER'},
        {_id: other, userName: 'other-user', email: 'other@example.test', role: 'USER'},
        {_id: admin, userName: 'admin-user', email: 'admin@example.test', role: 'ADMIN'},
    ])
    const app = express(); app.use(express.json())
    app.use('/api/catalog', require('../routes/api/games').router)
    app.get('/api/catalog/artwork/:hash',require('../services/pageArtwork').serve)
    app.use('/api/library', require('../routes/api/gameLibrary'))
    app.use('/api/media-list', require('../routes/api/mediaList'))
    app.use('/api/reviews', require('../routes/api/reviews'))
    app.use('/api/discussions', require('../routes/api/discussions'))
    server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); base = `http://127.0.0.1:${server.address().port}`
    const upstreamApp = express()
    upstreamApp.get('/fast', (req, res) => upstreamFailure ? res.status(503).json({}) : res.json({'294820': 1700000000}))
    upstreamApp.get('/full/:id', (req, res) => res.json({name: 'F95 Title', version: 'Chapter 3', status: '2', score: '4', votes: '10'}))
    upstream = upstreamApp.listen(0, '127.0.0.1'); await once(upstream, 'listening'); upstreamBase = `http://127.0.0.1:${upstream.address().port}`
})
after(async () => {
    if (server) await new Promise(resolve => server.close(resolve))
    if (upstream) await new Promise(resolve => upstream.close(resolve))
    await mongoose.disconnect()
    if (mongo) await mongo.stop()
})

test('game catalog lifecycle, concurrency, ownership and outage recovery', async t => {
    let id, f95
    await t.test('concurrent imports converge and interrupted reservations recover', async () => {
        const identity = sourceIdentity('VNDB', 'v17')
        const ids = await Promise.all(Array.from({length: 8}, () => materializeSource(identity, snapshot, user)))
        id = String(ids[0])
        assert.ok(ids.every(value => String(value) === id))
        assert.equal(await Entity.countDocuments(), 1)
        assert.equal(await Source.countDocuments(), 1)
        await Entity.deleteOne({_id: id})
        assert.equal(String(await materializeSource(identity, null, user)), id)
        assert.equal(await Entity.countDocuments(), 1)
    })
    await t.test('attaching sources preserves canonical identity and rejects conflicting links', async () => {
        f95 = await attachSource(id, 'F95', '294820', admin)
        await Source.updateOne({_id: f95._id}, {$set: snapshotPatch(snapshot)})
        const detail = await gameDetail(id)
        assert.equal(detail.sources.length, 2)
        assert.equal(detail.entityRef.key, `OMNILIST:GAME:${id}`)
        const different = await materializeSource(sourceIdentity('VNDB', 'v18'), snapshot, user)
        await assert.rejects(attachSource(different, 'F95', '294820', admin), {code: 'source_conflict'})
        const rejected = await request(`/api/catalog/games/${id}/sources`, {method: 'POST', body: {source: 'STEAM', externalId: '123'}})
        assert.equal(rejected.status, 403)
    })
    await t.test('VN and AVN views share one rating and private state, excluded from legacy reads', async () => {
        await Entity.updateOne({_id: id}, {$set: {classifications: ['VN', 'AVN'], adult: 'adult'}})
        const body = {status: 'playing', rating: 8, progress: 25, notes: 'private note', personalTags: ['private tag'], installedVersion: {value: 'Chapter 2', sourceRecordId: String(f95._id)}}
        const [a, b] = await Promise.all([request(`/api/library/games/${id}`, {method: 'PUT', body}), request(`/api/library/games/${id}`, {method: 'PUT', body})])
        assert.equal(a.status, 200); assert.equal(b.status, 200)
        assert.equal(await Item.countDocuments({catalogEntityId: id, user}), 1)
        assert.equal((await request(`/api/library/games/${id}`)).body.notes, 'private note')
        assert.equal((await request(`/api/library/games/${id}`, {as: other})).body, null)
        const clear = await request(`/api/library/games/${id}`, {method:'PUT',body:{rating:null}})
        assert.equal(clear.body.rating,-1)
        assert.equal(clear.body.progress,25)
        await request(`/api/library/games/${id}`, {method:'PUT',body:{rating:8}})
        const publicRows = (await request(`/api/media-list/${user}?includeAdult=true`, {as: other})).body
        assert.equal((await request(`/api/media-list/${user}`, {as: other})).body.length, 0)
        assert.equal(publicRows[0].notes, undefined)
        assert.equal(publicRows[0].installedVersion, undefined)
        assert.equal(publicRows[0].personalTags, undefined)
        for (const classification of ['VN', 'AVN']) {
            const results = (await request(`/api/catalog/games/search?classification=${classification}&includeAdult=true`)).body
            assert.ok(results.some(game => game.id === id))
        }
        assert.equal((await request('/api/catalog/games/search')).body.length, 0)
        assert.equal((await request('/api/catalog/games/search?paginated=true')).body.hidden,true)
        assert.equal((await request('/api/catalog/games/v17?includeAdult=true')).body.id,id)
        await Entity.updateOne({_id:id},{$set:{classifications:['AVN'],mergedInto:null}})
        const browse = await request('/api/catalog/games/search?classification=VN&includeAdult=true&paginated=true')
        assert.ok(browse.body.results.some(game=>game.id===id))
        await Entity.updateOne({_id:id},{$set:{classifications:['VN','AVN']},$unset:{mergedInto:1}})
        await Source.updateOne({_id:f95._id},{$set:{'metadata.threadId':'294820','metadata.threadUrl':f95.url}})
        await require('../models/f95Credit').create({_id:'294820',profiles:['patreon:old-name']})
        const search = term=>request('/api/catalog/games/search?includeAdult=true&search='+encodeURIComponent(term))
        for (const handle of ['Old-Name','@old-name','patreon:old-name'])
            assert.deepEqual((await search(handle)).body.map(g=>g.id),[id])
        assert.deepEqual((await search('itch:old-name')).body,[])
        assert.deepEqual((await request('/api/catalog/games/search?search=old-name')).body,[])
        assert.equal((await gameDetail(id)).communityRating.count, 1)
        assert.equal((await gameDetail(id)).communityRating.average, 8)
        const item = await Item.findOne({catalogEntityId: id, user})
        const forbidden = await fetch(`${base}/api/media-list/${item._id}`, {method: 'DELETE', headers: {Authorization: `Bearer ${token(other)}`}})
        assert.equal(forbidden.status, 404)
        assert.equal(await Item.countDocuments({catalogEntityId: id, user}), 1)
    })
    await t.test('favorites and social posts use the canonical game reference', async () => {
        await request(`/api/library/games/${id}/favorite`, {method: 'PUT', body: {favorite: true}})
        await request(`/api/library/games/${id}/favorite`, {method: 'PUT', body: {favorite: true}})
        const profile = await User.findById(user).lean()
        assert.equal(profile.userProfile.favorites.mediaFavorites.length, 1)
        for (const collection of ['reviews', 'discussions']) {
            const post = await request(`/api/${collection}`, {method: 'POST', body: {user: String(other), source: 'F95', mediaType: 'AVN', subjectId: '294820', title: 'Thoughts', subject: 'Title', body: 'Review body'}})
            assert.equal(post.status, 201)
            assert.equal(post.body.entityRef.key, `OMNILIST:GAME:${id}`)
            assert.equal(post.body.user._id, String(user))
            assert.equal((await request(`/api/${collection}/media/GAME/${id}`)).body.length, 1)
            assert.equal((await request(`/api/${collection}/media/AVN/294820`)).body.length, 1)
        }
    })
    await t.test('migration audit reports duplicate legacy state without mutating it', async () => {
        const legacy = await Item.create({user, mediaType: 'VN', source: 'VNDB', sourceId: 'v17', title: 'Old title'})
        const {audit} = require('../scripts/migrateGameEntities')
        const report = await audit()
        assert.equal(report.conflicts.length, 1)
        assert.ok(report.patches.some(patch => String(patch.id) === String(legacy._id) && patch.after.catalogEntityId === id))
        assert.equal((await Item.findById(legacy._id)).catalogEntityId, undefined)
        await Item.deleteOne({_id: legacy._id})
    })
    await t.test('durable refresh deduplicates, recovers expired leases and preserves data on failure', async () => {
        process.env.F95_PROVIDER = 'self-hosted'; process.env.F95_INDEXER_URL = upstreamBase
        const tracked = await request(`/api/library/games/${id}`,{method:'PUT',
            body:{status:'caught-up',playedVersion:{value:'Chapter 2',sourceRecordId:String(f95._id)}}})
        assert.equal(tracked.status,200)
        assert.equal(tracked.body.status,'caught-up')
        assert.equal((await Source.findById(f95._id).lean()).metadata.currentVersion,'Chapter 2')
        await Job.deleteMany({})
        await Promise.all(Array.from({length: 5}, () => enqueueRefresh(f95, true)))
        assert.equal(await Job.countDocuments(), 1)
        await Job.updateOne({_id: f95._id}, {$set: {state: 'running', leaseUntil: new Date(0)}})
        await runRefreshJob()
        const refreshed = await Source.findById(f95._id).lean()
        assert.equal(refreshed.metadata.currentVersion, 'Chapter 3')
        assert.equal(refreshed.fetchedVia, 'self-hosted')
        const afterRelease = (await request(`/api/library/games/${id}`)).body
        assert.equal(afterRelease.notes,'private note')
        assert.equal(afterRelease.status,'caught-up')
        assert.equal(afterRelease.playedVersion.value,'Chapter 2')
        upstreamFailure = true
        await mongoose.connection.collection('gameProviderBudgets').updateMany({}, {$set: {nextAt: new Date(0)}})
        await Job.updateOne({_id: f95._id}, {$set: {state: 'pending', nextAt: new Date(0)}})
        await runRefreshJob()
        const stale = await Source.findById(f95._id).lean()
        assert.equal(stale.metadata.currentVersion, 'Chapter 3')
        assert.equal(stale.error.code, 'unavailable')
        assert.equal((await gameDetail(id, {refresh: false})).sources.length, 2)
        assert.equal((await Job.findById(f95._id)).state, 'pending')
    })
})

test('saved game discovery separates visual novels, ranks before paging and respects cover visibility',async()=>{
    const games=await Entity.insertMany(Array.from({length:23},(_,i)=>({
        title:'Discovery '+i,kind:i===21?'AVN':'GAME',adult:i<21?'non-adult':'adult',
        createdAt:new Date(Date.UTC(2018,0,1+i)),updatedAt:new Date(Date.UTC(2026,0,31-i)),
    })))
    const {Artwork}=require('../models/pageArchive')
    const {prefix}=require('../services/pageArtwork')
    const image=await require('sharp')({create:{width:64,height:64,channels:3,background:'#224466'}}).jpeg().toBuffer()
    const hash=require('node:crypto').createHash('sha256').update(image).digest('hex')
    const path=prefix+hash
    await Artwork.create({_id:hash,mime:'image/jpeg',bytes:image,storedAt:new Date()})
    const rows=games.map((game,i)=>{
        const ref=sourceIdentity('F95',String(35141+i))
        return {...ref,entityId:game._id,lastSuccessAt:new Date(),metadata:{
            title:game.title,threadId:ref.externalId,threadUrl:ref.url,sourceType:'14',
            tags:i===22?['visual novel','Hidden']:i===21?['Drama']:i===20?['Drama','Comedy']:['Drama'],
            rating:{average:i===0?4.9:3,count:3,scale:5,source:'F95'},...(i===22 && {image:path}),
        }}
    })
    await Source.insertMany(rows)
    await Item.create({user,catalogEntityId:games[0]._id,title:'Discovery 0',mediaType:'GAME',rating:1})
    await Item.create({user,catalogEntityId:games[1]._id,title:'Discovery 1',mediaType:'GAME',rating:9.5})
    await Item.create({user:other,catalogEntityId:games[2]._id,title:'Discovery 2',mediaType:'GAME',rating:10,companionPrivate:true})
    const browse=async params=>{
        const response=await request('/api/catalog/games/search?paginated=true&search=Discovery&'+params)
        assert.equal(response.status,200)
        return response.body
    }
    const recent=await browse('classification=GAME')
    assert.equal(recent.results.length,20)
    assert.equal(recent.more,true)
    assert.deepEqual(recent.genres,['Comedy','Drama'])
    assert.equal(recent.results[0].id,String(games[20]._id))
    const scores=await browse('classification=GAME&sort=score&includeAdult=true')
    assert.equal(scores.results[0].id,String(games[1]._id))
    assert.equal(scores.results[0].averageScore,95)
    const last=await browse('classification=GAME&sort=score&page=2&includeAdult=true')
    assert.deepEqual(last.results.map(row=>row.averageScore),[10])
    assert.equal(last.results[0].providerRating.average,4.9)
    assert.equal(last.more,false)
    const tagged=await browse('classification=GAME&genre=drama&exclude=Comedy')
    assert.equal(tagged.results.length,20)
    assert.equal(tagged.more,false)
    // A warmed results page must not pin old ratings or provider details.
    await Item.updateOne({catalogEntityId:games[0]._id},{$set:{rating:10}})
    assert.equal((await browse('classification=GAME&sort=score')).results[0].id,String(games[0]._id))
    await Source.updateOne({entityId:games[0]._id},{$set:{'metadata.tags':['Adventure']}})
    assert.equal((await browse('classification=GAME&genre=adventure')).results.length,1)
    await Entity.updateOne({_id:games[0]._id},{$set:{adult:'adult'}})
    assert.ok(!(await browse('classification=GAME')).genres.includes('Adventure'))
    const visual=await browse('classification=VN&includeAdult=true')
    assert.equal(visual.results.length,2)
    assert.equal(visual.results[0].coverImage.large,path+'?includeAdult=true')
    const cover=async(url,status)=>{
        const response=await fetch(base+url)
        assert.equal(response.status,status)
        await response.arrayBuffer()
        return response
    }
    await cover(path,404)
    assert.equal((await cover(path+'?includeAdult=true&w=160',200)).headers.get('cache-control'),'private, no-store')
    await Entity.updateOne({_id:games[22]._id},{$set:{provisionalOwner:user}})
    await cover(path+'?includeAdult=true',404)
})
