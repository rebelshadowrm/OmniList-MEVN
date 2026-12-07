const {fork} = require('node:child_process')
const {randomBytes} = require('node:crypto')
const {once} = require('node:events')
const {access, mkdtemp, rm} = require('node:fs/promises')
const {createServer} = require('node:http')
const {tmpdir} = require('node:os')
const {join} = require('node:path')
const {MongoMemoryReplSet} = require('mongodb-memory-server-core')

async function waitForWebsite(website, url) {
    const signal = AbortSignal.timeout(15_000)
    const [ready] = await Promise.race([once(website, 'message', {signal}), once(website, 'exit', {signal}).then(() => {
        throw new Error('The isolated Website exited during startup.')
    })])
    if (ready.port !== Number(new URL(url).port)) throw new Error('Unexpected Website port.')
    const result = await fetch(url + '/api/companion/v1/capabilities', {signal})
    const capability = await result.json()
    if (!capability.available || capability.savedWork?.gameRefresh?.revision !== 1) {
        throw new Error('The isolated Website did not advertise Desktop refresh.')
    }
}

function providerFixture() {
    const seen = new Map()
    return createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1')
        const respond = (status, body) => {
            res.writeHead(status, {'Content-Type':'application/json'})
            res.end(JSON.stringify(body))
        }
        const id = url.pathname === '/fast' ? url.searchParams.get('ids') : /^\/full\/(99101|99102)$/.exec(url.pathname)?.[1]
        if (req.method !== 'GET' || !['99101','99102'].includes(id)) return respond(404, {})
        if (url.pathname === '/fast') return respond(200, {[id]:1700000000})
        const call = (seen.get(id) ?? 0) + 1
        seen.set(id, call)
        if (id === '99102' && call === 2) {
            res.setHeader('Retry-After','5')
            return respond(429, {})
        }
        if (id === '99102' && call === 3) return respond(503, {})
        return respond(200, {
            name:id === '99101' ? 'Synthetic Harbor Game' : 'Synthetic Patch Game',
            version:call === 1 ? '1.0' : '1.1', status:'2',
            description:'Synthetic public release metadata.', tags:[42,'Synthetic tag'],
        })
    })
}

async function stop(child) {
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
    const ended = once(child, 'exit')
    child.kill()
    await ended
}

async function main() {
    const [portArgument = '5197', providerMode = 'fixture', ...extra] = process.argv.slice(2)
    const port = Number(portArgument)
    if (!Number.isInteger(port) || port < 1024 || port > 65535 ||
        !['fixture','disabled'].includes(providerMode) || extra.length) {
        throw new Error('Usage: node server/scripts/companionSandbox.cjs [port] [fixture|disabled]')
    }
    if (!process.env.MONGOMS_SYSTEM_BINARY) throw new Error('Set MONGOMS_SYSTEM_BINARY to a local mongod executable.')
    await access(process.env.MONGOMS_SYSTEM_BINARY)
    await access(join(__dirname, '../public/index.html'))
    const cwd = await mkdtemp(join(tmpdir(), 'omnilist-companion-sandbox-'))
    const origin = 'http://127.0.0.1:' + port
    let database, provider, website, worker
    const finish = new Promise(resolve => {
        process.once('SIGINT', resolve)
        process.once('SIGTERM', resolve)
    })
    try {
        const name = 'omnilist_companion_sandbox'
        database = await MongoMemoryReplSet.create({
            binary:{systemBinary:process.env.MONGOMS_SYSTEM_BINARY},
            instanceOpts:[{dbPath:cwd}],
            replSet:{dbName:name,count:1,ip:'127.0.0.1'},
        })
        const uri = database.getUri(name)
        if (!/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri)) throw new Error('Expected a disposable loopback replica set.')
        if (providerMode === 'fixture') {
            provider = providerFixture().listen(0, '127.0.0.1')
            await once(provider, 'listening')
        }
        const env = {
            SystemRoot:process.env.SystemRoot, PATH:process.env.PATH, TEMP:process.env.TEMP,
            NODE_ENV:'production', HOST:'127.0.0.1', PORT:String(port), MONGODB_URI:uri, OMNILIST_SITE_ORIGIN:origin,
            ACCESS_TOKEN_SECRET:randomBytes(32).toString('hex'), REFRESH_TOKEN_SECRET:randomBytes(32).toString('hex'),
            OMNILIST_COMPANION_ENABLED:'1', OMNILIST_SAVED_WORK_V1_ENABLED:'1', OMNILIST_COMPANION_GAME_REFRESH_ENABLED:'1',
            F95_PROVIDER:provider ? 'self-hosted' : 'disabled',
            ...(provider && {F95_INDEXER_URL:'http://127.0.0.1:' + provider.address().port,
                OMNILIST_GAME_ENROLLMENT_PROVIDERS:'F95'}),
        }
        const options = {cwd, env, execArgv:['--require',require.resolve('../tests/fixtures/companionLoopback.cjs')]}
        website = fork(require.resolve('../index'), [], options)
        await waitForWebsite(website, origin)
        worker = fork(require.resolve('./gameRefreshWorker'), [], options)
        console.log(JSON.stringify({origin,websitePid:website.pid,workerPid:worker.pid,providerMode,
            schema:'/api/companion/v1/saved-work.schema.json'}))
        await Promise.race([finish,...[website,worker].map(child => once(child, 'exit').then(([code]) => {
            throw new Error('A sandbox process exited with code ' + code)
        }))])
    } finally {
        await Promise.all([stop(website),stop(worker)])
        if (provider) await new Promise(resolve => provider.close(resolve))
        await database?.stop()
        await rm(cwd, {recursive:true,force:true})
    }
}

if (require.main === module) main().catch(error => {
    console.error(error.message)
    process.exitCode = 1
})
