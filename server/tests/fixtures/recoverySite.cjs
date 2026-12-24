const assert = require('node:assert/strict')
const {fork} = require('node:child_process')
const {randomUUID} = require('node:crypto')
const {once} = require('node:events')
const {setTimeout:delay} = require('node:timers/promises')
const {mkdtemp,rm} = require('node:fs/promises')
const {tmpdir} = require('node:os')
const {join} = require('node:path')
const mongoose = require('mongoose')
const {MongoMemoryReplSet} = require('mongodb-memory-server-core')
const Device = require('../../models/companionDevice')
const {generateAccessToken} = require('../../security/authenticateUser')

const api = '/api/companion/v1'
const batches = api + '/reading-batches'
async function withSite(run) {
    const cwd = await mkdtemp(join(tmpdir(),'omni-recovery-'))
    const secret = randomUUID()
    const calls = []
    const previous = process.env.ACCESS_TOKEN_SECRET
    process.env.ACCESS_TOKEN_SECRET = secret
    let db, child, origin, uri
    async function stop() {
        if (child && child.exitCode === null && child.signalCode === null) {
            const ended = once(child,'exit')
            child.kill()
            await ended
        }
    }
    async function restart(providers = 'KITSU,MANGAUPDATES', recovered = false, indexer, archiveMode, vndb = false) {
        if(indexer)assert.match(indexer,/^http:\/\/127\.0\.0\.1:\d+$/)
        await stop()
        child = fork(require.resolve('../../index'),[],{
            cwd,silent:true,execArgv:['--require',require.resolve('./companionLoopback.cjs'),
                '--require',require.resolve('./recoveryProviders.cjs'),
                ...(archiveMode?['--require',require.resolve('./pageProviders.cjs')]:[])],
            env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,TEMP:process.env.TEMP,
                MONGODB_URI:uri,HOST:'127.0.0.1',PORT:'0',OMNILIST_SITE_ORIGIN:'http://127.0.0.1',
                ACCESS_TOKEN_SECRET:secret,REFRESH_TOKEN_SECRET:randomUUID(),
                ...(archiveMode && {OMNI_PAGE_FIXTURE:archiveMode,TMDB_API_KEY:'fixture'}),
                ...(archiveMode==='repair' && {OMNILIST_SAVED_WORK_V1_ENABLED:'1'}),
                ...(vndb && {OMNILIST_GAME_ENROLLMENT_PROVIDERS:'VNDB'}),
                ...(indexer && {F95_PROVIDER:'self-hosted',F95_INDEXER_URL:indexer,OMNILIST_GAME_ENROLLMENT_PROVIDERS:'F95'}),
                OMNILIST_READING_BATCH_PROVIDERS:providers,...(recovered && {FIXTURE_RECOVERED:'1'})},
        })
        child.stderr.pipe(process.stderr,{end:false})
        child.stdout.resume()
        child.on('message',msg => { if (msg.provider) calls.push(msg) })
        const [ready] = await Promise.race([once(child,'message',{signal:AbortSignal.timeout(30000)}),
            once(child,'exit').then(() => { throw Error('Fixture Website exited during startup') })])
        origin = 'http://127.0.0.1:' + ready.port
    }
    async function send(path,token,body,status=200,key=randomUUID(),method=body === undefined ? 'GET' : 'POST') {
        const result = await fetch(origin + path,{method,headers:{'Content-Type':'application/json',
            'Idempotency-Key':key,...(token && {Authorization:'Bearer ' + token})},
            body:JSON.stringify(body),signal:AbortSignal.timeout(45000)})
        const value = await result.json()
        assert.equal(result.status,status,method + ' ' + path + ' ' + (value?.code ?? '') + ' ' + (value?.message ?? ''))
        return value
    }
    async function loseStageResponse(token,body,key) {
        const result = await fetch(origin+batches,{method:'POST',headers:{Authorization:'Bearer '+token,
            'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify(body)})
        assert.equal(result.status,202)
        // Simulate the deadline expiring after headers but before the client consumes the body.
        const deadline = AbortSignal.timeout(1)
        await delay(5)
        await result.body.cancel()
        deadline.throwIfAborted()
    }
    async function account(name) {
        const credentials = {email:name+'@example.test',password:randomUUID()}
        const {_id:owner} = await send('/api/register',null,credentials,201)
        const login = async () => (await send('/api/login',null,credentials)).accessToken
        const issue = async clientId => {
            const device = await Device.create({owner,clientId,state:'active',sessionVersion:0,expiresAt:new Date(Date.now()+3600000)})
            return generateAccessToken({_id:owner,sessionVersion:0},{deviceSessionId:device.id})
        }
        return {owner,login,website:await login(),browser:await issue('omnilist-browser'),desktop:await issue('omnilist-desktop')}
    }
    try {
        db = await MongoMemoryReplSet.create({replSet:{count:1,ip:'127.0.0.1'}})
        uri = db.getUri('omnilist_recovery_disposable')
        assert.match(uri,/^mongodb:\/\/127\.0\.0\.1:\d+\/omnilist_recovery_disposable/)
        await mongoose.connect(uri)
        await restart()
        await run({account,restart,send,calls,uri,loseStageResponse,getOrigin:()=>origin})
    } finally {
        await stop()
        await mongoose.disconnect()
        await db?.stop()
        await rm(cwd,{recursive:true,force:true})
        if (previous === undefined) delete process.env.ACCESS_TOKEN_SECRET
        else process.env.ACCESS_TOKEN_SECRET = previous
    }
}
module.exports = {withSite,api,batches}
