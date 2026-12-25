const assert = require('node:assert/strict')
const {fork} = require('node:child_process')
const {randomUUID} = require('node:crypto')
const {once} = require('node:events')
const {mkdtemp, rm} = require('node:fs/promises')
const {createServer} = require('node:http')
const {tmpdir} = require('node:os')
const {join} = require('node:path')
const test = require('node:test')
const {setTimeout:delay} = require('node:timers/promises')
const mongoose = require('mongoose')
const {MongoMemoryReplSet} = require('mongodb-memory-server-core')
const Device = require('../models/companionDevice')
const Batch = require('../models/gameRefreshBatch')
const Item = require('../models/mediaListItem')
const {Entity,Job,Source} = require('../services/gameCatalog')
const {generateAccessToken} = require('../security/authenticateUser')
const {sourceIdentity,gameRef} = require('../utils/gameInput')

const route = '/api/companion/v1/game-refresh-batches'

test('Desktop refresh batches keep a durable owner receipt through quota, failure, retry and restart', {timeout:90_000}, async () => {
    const directory = await mkdtemp(join(tmpdir(),'omnilist-game-refresh-'))
    const accessSecret = randomUUID()
    const refreshSecret = randomUUID()
    let replica, website, base, uri, log = ''
    let providerStatus = 429
    const attempts = []
    const provider = createServer((req,res) => {
        attempts.push(req.url)
        res.setHeader('Content-Type','application/json')
        if (req.url === '/fast?ids=99111') return res.end(JSON.stringify({'99111':1700000000}))
        if (req.url === '/full/99111?ts=1700000000') {
            if (providerStatus !== 200) {
                res.statusCode = providerStatus
                if (providerStatus === 429) res.setHeader('Retry-After','75')
                return res.end('{}')
            }
            return res.end(JSON.stringify({name:'Synthetic Work',version:'1.1',status:'2'}))
        }
        res.statusCode = 404
        res.end('{}')
    }).listen(0,'127.0.0.1')
    await once(provider,'listening')
    const providerOrigin = 'http://127.0.0.1:' + provider.address().port
    const runWorker = async () => {
        const worker = fork(require.resolve('../scripts/gameRefreshWorker'),['--once'],{
            cwd:directory,silent:true,
            execArgv:['--require',require.resolve('./fixtures/companionLoopback.cjs')],
            env:{SystemRoot:process.env.SystemRoot,PATH:process.env.PATH,TEMP:process.env.TEMP,MONGODB_URI:uri,
                F95_PROVIDER:'self-hosted',F95_INDEXER_URL:providerOrigin},
        })
        let error = ''
        worker.stderr.on('data',chunk => { error += chunk })
        worker.stdout.resume()
        const [code] = await once(worker,'exit')
        assert.equal(code,0,error)
        // The web timer can claim this fixture's only job while --once
        // exits idle. On Windows child.kill() can then interrupt the web
        // worker before its receipt commits. Wait only for that active
        // lease, and fail well before it could expire and be reclaimed.
        const deadline = Date.now() + 5000
        while (await Job.exists({state:'running'})) {
            assert.ok(Date.now() < deadline,'the active refresh worker did not finish')
            await delay(25)
        }
    }
    const start = async ({providerEnabled = true, refreshEnabled = true} = {}) => {
        website = fork(require.resolve('../index'),[],{
            cwd:directory,silent:true,
            // Either worker can win the lease. Both must see the same
            // loopback F95 fixture, including when the web timer fires.
            execArgv:['--require',require.resolve('./fixtures/companionLoopback.cjs')],
            env:{SystemRoot:process.env.SystemRoot,PATH:process.env.PATH,TEMP:process.env.TEMP,
                HOST:'127.0.0.1',PORT:'0',OMNILIST_SITE_ORIGIN:'http://127.0.0.1',MONGODB_URI:uri,
                ACCESS_TOKEN_SECRET:accessSecret,REFRESH_TOKEN_SECRET:refreshSecret,
                NODE_ENV:'production',OMNILIST_COMPANION_ENABLED:'1',OMNILIST_SAVED_WORK_V1_ENABLED:'1',
                OMNILIST_COMPANION_GAME_REFRESH_ENABLED:refreshEnabled ? '1' : '0',
                F95_PROVIDER:providerEnabled ? 'self-hosted' : 'disabled',F95_INDEXER_URL:providerOrigin},
        })
        website.stderr.on('data',chunk => { log += chunk })
        const [ready] = await Promise.race([once(website,'message'),
            once(website,'exit').then(code => { throw new Error('Website exited ' + code + ': ' + log) })])
        base = 'http://127.0.0.1:' + ready.port
    }
    const stop = async () => {
        if (!website || website.exitCode !== null || website.signalCode !== null) return
        const exited = once(website,'exit')
        website.kill()
        await exited
    }
    async function call(path,{token,body,key,expected=200} = {}) {
        const response = await fetch(base + path,{method:body === undefined ? 'GET' : 'POST',
            signal:AbortSignal.timeout(10_000),headers:{'Content-Type':'application/json',
                ...(token && {Authorization:'Bearer ' + token}),...(key && {'Idempotency-Key':key})},
            ...(body !== undefined && {body:JSON.stringify(body)}),
        })
        const payload = await response.text()
        assert.equal(response.status,expected,payload + ' ' + log)
        return {value:JSON.parse(payload),headers:response.headers}
    }
    async function register(name) {
        const credentials = {email:name+'@example.test',password:'synthetic-refresh-test'}
        const {value:user} = await call('/api/register',{body:credentials,expected:201})
        const {value:session} = await call('/api/login',{body:credentials})
        return {id:user._id,website:session.accessToken}
    }
    async function issue(owner,clientId) {
        const device = await Device.create({owner,clientId,state:'active',sessionVersion:0,expiresAt:new Date(Date.now()+300_000)})
        return {device,token:generateAccessToken({_id:owner,sessionVersion:0},{deviceSessionId:device.id})}
    }
    const track = (owner,game) => Item.create({user:owner,catalogEntityId:game._id,mediaIdentityId:game._id,
        mediaType:'GAME',source:'OMNILIST',entityRef:gameRef(game.id),title:game.title,status:'caught-up',rating:9,
        playedVersion:{value:'1.0'}})
    const budgets = () => mongoose.connection.collection('gameProviderBudgets')
    const expire = provider => budgets().updateOne({_id:provider},{$set:{nextAt:new Date(0)}})

    try {
        const name = 'omnilist_game_refresh_disposable'
        replica = await MongoMemoryReplSet.create({replSet:{count:1,ip:'127.0.0.1',dbName:name}})
        uri = replica.getUri(name)
        assert.match(uri,/^mongodb:\/\/127\.0\.0\.1:/)
        await mongoose.connect(uri)
        process.env.ACCESS_TOKEN_SECRET = accessSecret
        await start()
        const owner = await register('refresh-owner')
        const peer = await register('refresh-peer')
        const desktop = await issue(owner.id,'omnilist-desktop')
        const other = await issue(peer.id,'omnilist-desktop')
        const browser = await issue(owner.id,'omnilist-browser')
        const [game, missing, privateGame] = await Entity.create([
            {title:'Synthetic Work',kind:'GAME'},{title:'Source Missing',kind:'GAME'},{title:'Peer Only',kind:'GAME'},
        ])
        const previousAt = new Date('2026-12-01T12:00:00Z')
        const source = await Source.create({...sourceIdentity('F95','99111'),entityId:game._id,
            metadata:{currentVersion:'1.0',status:'ongoing'},lastSuccessAt:previousAt})
        await track(owner.id,game)
        await track(owner.id,missing)
        await track(peer.id,game)
        await track(peer.id,privateGame)
        assert.equal((await call('/api/companion/v1/capabilities')).value.savedWork.gameRefresh.revision,1)
        const key = randomUUID()
        const body = {gameIds:[game.id,missing.id,privateGame.id]}
        await call(route,{body,key,expected:401})
        await call(route,{token:owner.website,body,key,expected:403})
        await call(route,{token:browser.token,body,key,expected:403})
        await call('/api/catalog/games/' + game.id + '/refresh',{token:desktop.token,body:{},expected:403})
        await call('/api/catalog/games/' + missing.id + '/refresh',{token:owner.website,body:{},expected:202})
        await call(route,{token:desktop.token,body:{gameIds:[game.id,game.id]},key,expected:400})
        await call(route,{token:desktop.token,body:{gameIds:Array.from({length:21},()=>new mongoose.Types.ObjectId().toHexString())},key,expected:400})
        await call(route,{token:desktop.token,body:{gameIds:[game.id],url:'https://example.test/'},key,expected:400})

        const [submitted, joined] = await Promise.all([
            call(route,{token:desktop.token,body,key,expected:202}),
            call(route,{token:other.token,body:{gameIds:[game.id]},key:randomUUID(),expected:202}),
        ])
        const batch = submitted.value
        assert.equal(submitted.headers.get('Location'),route + '/' + batch.batchId)
        assert.equal(submitted.headers.get('Cache-Control'),'private, no-store')
        assert.deepEqual(batch.rows.map(row => row.state),['accepted','missing-source','not-tracked'])
        assert.equal(batch.state,'pending')
        const row = batch.rows[0].sources[0]
        assert.equal(row.state,'queued')
        assert.equal(row.lastGood.currentVersion,'1.0')
        assert.equal(row.runId,joined.value.rows[0].sources[0].runId)
        assert.equal(await Job.countDocuments({_id:source.id}),1)
        assert.equal((await call(route,{token:desktop.token,body,key,expected:202})).value.batchId,batch.batchId)
        await call(route,{token:desktop.token,body:{gameIds:[game.id]},key,expected:409})
        const throttled = await call(route,{token:desktop.token,body,key:randomUUID(),expected:429})
        assert.ok(Number(throttled.headers.get('Retry-After')) > 0)
        assert.ok(Date.parse(throttled.value.retryAt))
        const batchPath = route + '/' + batch.batchId
        await call(batchPath,{token:other.token,expected:404})
        assert.deepEqual(attempts,[])

        const waitUntil = new Date(Date.now() + 60_000)
        await budgets().updateOne({_id:'F95'},{$set:{nextAt:waitUntil}},{upsert:true})
        const status = async path => (await call(path,{token:desktop.token})).value
        const queued = (await status(batchPath)).rows[0].sources[0]
        assert.equal(queued.state,'quota-wait')
        assert.equal(queued.retryAt,waitUntil.toISOString())
        await runWorker()
        const waiting = (await status(batchPath)).rows[0].sources[0]
        assert.equal(waiting.state,'quota-wait')
        assert.equal(waiting.errorCode,'rate_limited')
        assert.equal((await Job.findById(source.id)).attempts,0)
        assert.deepEqual(attempts,[])
        await expire('F95')
        await Job.updateOne({_id:source.id},{$set:{nextAt:new Date(0)}})
        const beforeLimit = Date.now()
        await runWorker()
        const remoteWait = (await status(batchPath)).rows[0].sources[0]
        assert.equal(remoteWait.state,'quota-wait')
        assert.equal(remoteWait.terminal,false)
        assert.equal(remoteWait.errorCode,'rate_limited')
        assert.ok(Date.parse(remoteWait.retryAt) >= beforeLimit + 75_000)
        assert.equal((await Job.findById(source.id)).attempts,0)
        await runWorker()
        assert.equal(attempts.length,2)
        providerStatus = 503
        await expire('F95')
        await Job.updateOne({_id:source.id},{$set:{nextAt:new Date(0)}})
        await runWorker()
        const failed = (await status(batchPath)).rows[0].sources[0]
        assert.equal(failed.state,'provider-failed')
        assert.equal(failed.terminal,true)
        assert.equal(failed.errorCode,'unavailable')
        assert.equal(failed.lastGood.currentVersion,'1.0')
        assert.ok(failed.retryAt)
        await runWorker()
        assert.equal((await Source.findById(source.id)).lastSuccessAt.toISOString(),previousAt.toISOString())

        providerStatus = 200
        await expire('COMPANION_GAME_REFRESH:' + owner.id)
        const retry = (await call(route,{token:desktop.token,body:{gameIds:[game.id]},key:randomUUID(),expected:202})).value
        assert.notEqual(retry.rows[0].sources[0].runId,row.runId)
        assert.equal(retry.rows[0].sources[0].state,'quota-wait')
        assert.ok(Date.parse(retry.rows[0].sources[0].retryAt) >= Date.parse(failed.retryAt))
        await expire('F95')
        await Job.updateOne({_id:source.id},{$set:{nextAt:new Date(0)}})
        await runWorker()
        await stop()
        await start({providerEnabled:false})
        const refreshed = (await status(route + '/' + retry.batchId)).rows[0].sources[0]
        assert.equal(refreshed.state,'refreshed')
        assert.equal(refreshed.terminal,true)
        assert.equal(refreshed.lastGood.currentVersion,'1.1')
        assert.equal(refreshed.lastGood.publisherStatus,'completed')
        assert.deepEqual((await status(batchPath)).rows[0].sources[0],failed)
        const saved = (await call('/api/library/games/' + game.id,{token:owner.website})).value
        assert.equal(saved.status,'caught-up')
        assert.equal(saved.playedVersion.value,'1.0')
        assert.equal(saved.rating,9)

        await expire('COMPANION_GAME_REFRESH:' + owner.id)
        const disabled = (await call(route,{token:desktop.token,body:{gameIds:[game.id]},key:randomUUID(),expected:202})).value
        assert.equal(disabled.state,'complete')
        assert.equal(disabled.rows[0].sources[0].state,'provider-disabled')
        assert.equal(disabled.rows[0].sources[0].lastGood.currentVersion,'1.1')
        assert.equal(attempts.length,6)
        await stop()
        await start({refreshEnabled:false})
        assert.equal((await call('/api/companion/v1/capabilities')).value.savedWork.gameRefresh,undefined)
        assert.equal((await call(batchPath,{token:desktop.token,expected:409})).value.code,'game_refresh_unavailable')
        assert.equal((await call('/api/library/games/' + game.id,{token:owner.website})).value.status,'caught-up')
        await stop()
        await start({providerEnabled:false})
        await Batch.updateOne({_id:batch.batchId},{$set:{expiresAt:new Date(0)}})
        await call(batchPath,{token:desktop.token,expected:404})
        assert.equal((await call('/api/catalog/games/' + game.id)).value.sources[0].metadata.currentVersion,'1.1')
        assert.equal((await call('/api/library/games/' + game.id,{token:owner.website})).value.rating,9)
        const savedRow = await Item.findOne({user:owner.id,catalogEntityId:game.id})
        await savedRow.deleteOne()
        const removed = await status(route + '/' + retry.batchId)
        assert.deepEqual(removed.rows,[{gameId:game.id,state:'not-tracked',sources:[]}])
        await Device.updateOne({_id:desktop.device._id},{$set:{state:'revoked'}})
        await call(route + '/' + retry.batchId,{token:desktop.token,expected:403})
    } finally {
        await stop()
        await mongoose.disconnect()
        await replica?.stop()
        await new Promise(resolve => provider.close(resolve))
        await rm(directory,{recursive:true,force:true})
    }
})
