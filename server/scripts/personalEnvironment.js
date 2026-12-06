const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {spawn, spawnSync} = require('node:child_process')
const {randomBytes, randomUUID, createHash} = require('node:crypto')
const {setTimeout: delay} = require('node:timers/promises')
const {parse} = require('dotenv')

const root = path.resolve(__dirname, '../..')
const state = path.join(process.env.LOCALAPPDATA ?? process.env.XDG_STATE_HOME ?? path.join(os.homedir(), '.local', 'state'), 'OmniList', 'personal')
const config = path.join(state, 'mongo.env')
const composeFile = path.join(root, 'deploy', 'companion-personal', 'compose.yaml')
const nuxtRelease = path.join(state, 'nuxt-release.json')
const siteOrigin = 'http://127.0.0.1:5100'
const apiOrigin = 'http://127.0.0.1:5101'
const mongoPort = 27183
const database = 'omnilist_personal'
const compose = ['compose', '-f', composeFile]
const mongoShell = ['mongosh', '--nodb', '--quiet', '--eval']
const adminConnection = `
    const connection = new Mongo("mongodb://" + process.env.MONGO_INITDB_ROOT_USERNAME + ":" +
        process.env.MONGO_INITDB_ROOT_PASSWORD + "@127.0.0.1:27017/admin?directConnection=true")
    const admin = connection.getDB("admin")
`

function docker(args, options = {}) {
    const result = spawnSync('docker', args, {
        env: {...process.env, OMNILIST_PERSONAL_CONFIG: config}, stdio: 'inherit', ...options,
    })
    if (result.error) throw result.error
    if (result.status !== 0 && options.stdio !== 'ignore') throw new Error(`Docker command failed (${result.status})`)
    return result.status === 0
}

function inMongo(args, options) {
    return docker([...compose, 'exec', '-T', 'mongo', ...args], options)
}

function provisionConfig() {
    fs.mkdirSync(state, {recursive: true, mode: 0o700})
    if (fs.existsSync(config)) return
    const values = {
        MONGO_INITDB_ROOT_USERNAME: 'omnilist_backup_admin',
        MONGO_INITDB_ROOT_PASSWORD: randomBytes(32).toString('hex'),
        OMNILIST_REPLICA_KEY: randomBytes(64).toString('base64'),
        OMNILIST_INSTANCE_ID: randomUUID(),
        OMNILIST_DB_USER: 'omnilist_app',
        OMNILIST_DB_PASSWORD: randomBytes(32).toString('hex'),
        ACCESS_TOKEN_SECRET: randomBytes(48).toString('hex'),
        REFRESH_TOKEN_SECRET: randomBytes(48).toString('hex'),
    }
    fs.writeFileSync(config, Object.entries(values).map(([key, value]) => key + '=' + value).join('\n') + '\n',
        {flag: 'wx', mode: 0o600})
}

async function retry(check, message) {
    for (let attempt = 0; attempt < 45; attempt++) {
        if (check()) return
        await delay(1000)
    }
    throw new Error(message)
}

async function start() {
    provisionConfig()
    docker([...compose, 'up', '-d', 'mongo'])
    await retry(() => inMongo([...mongoShell, adminConnection + `
        const hello = admin.runCommand({hello: 1})
        if (hello.isreplicaset && !hello.setName) {
            admin.runCommand({replSetInitiate: {_id: "omnilist-personal", members: [{_id: 0, host: "localhost:27017"}]}})
            quit(1)
        }
        quit(hello.setName === "omnilist-personal" && hello.isWritablePrimary ? 0 : 1)
    `], {stdio: 'ignore'}), 'Personal MongoDB replica set did not become ready')
    inMongo([...mongoShell, adminConnection + `
        const target = connection.getDB(${JSON.stringify(database)})
        const marker = target.omnilistEnvironment.findOne({_id: "environment"})
        const instance = process.env.OMNILIST_INSTANCE_ID
        if (marker && (marker.mode !== "personal" || marker.instance !== instance)) quit(2)
        if (!marker && target.getCollectionNames().length) quit(3)
        if (!target.getRole("omnilistApplication")) {
            target.createRole({role: "omnilistApplication", roles: [], privileges: [{
                resource: {db: target.getName(), collection: ""},
                actions: ["find", "insert", "update", "remove", "createCollection", "createIndex",
                    "listCollections", "listIndexes", "collStats", "changeStream"]
            }]})
        }
        if (!target.getUser(process.env.OMNILIST_DB_USER)) {
            target.createUser({user: process.env.OMNILIST_DB_USER, pwd: process.env.OMNILIST_DB_PASSWORD,
                roles: [{role: "omnilistApplication", db: target.getName()}]})
        }
        if (!marker) target.omnilistEnvironment.insertOne({_id: "environment", mode: "personal", instance, version: 1})
    `])
    console.log('Personal MongoDB is ready on 127.0.0.1:' + mongoPort)
}

function build() {
    fs.mkdirSync(state, {recursive: true, mode: 0o700})
    const checkedState = fs.realpathSync(state)
    const staging = fs.mkdtempSync(path.join(checkedState, 'nuxt-candidate-'))
    const candidate = path.join(staging, 'output')
    const nuxt = path.join(root, 'nuxt-app')
    const cli = path.join(nuxt, 'node_modules', 'nuxt', 'bin', 'nuxt.mjs')
    const result = spawnSync(process.execPath, [cli, 'build'], {cwd: nuxt, stdio: 'inherit',
        env: {...serverEnvironment(), OMNILIST_NUXT_OUTPUT_DIR: candidate}})
    if (result.error) throw result.error
    if (result.status !== 0 || !fs.existsSync(path.join(candidate, 'server', 'index.mjs'))) {
        throw new Error('Personal Nuxt build failed. Check client and Nuxt dependencies.')
    }
    // Nitro on Windows can use absolute junctions inside its bundle. Keep each build where it was compiled.
    const pending = path.join(staging, 'release.json')
    fs.writeFileSync(pending, JSON.stringify({build: path.basename(staging)}) + '\n', {flag: 'wx'})
    fs.renameSync(pending, nuxtRelease)
}

function serverEnvironment() {
    return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        !/^(?:MONGODB_|DB_|OMNILIST_|F95_|ACCESS_TOKEN_|REFRESH_TOKEN_|NUXT_|NITRO_|API_PROXY_TARGET$|NODE_ENV$|PORT$|HOST$|NODE_OPTIONS$)/i.test(key)))
}

function serve() {
    if (!fs.existsSync(nuxtRelease)) throw new Error('Build the personal Nuxt site before serving it: npm run personal -- build')
    const {build} = JSON.parse(fs.readFileSync(nuxtRelease, 'utf8'))
    if (typeof build !== 'string' || !/^nuxt-candidate-[A-Za-z0-9]{6}$/.test(build)) throw new Error('Invalid personal Nuxt build pointer')
    const entry = path.join(fs.realpathSync(state), build, 'output', 'server', 'index.mjs')
    if (!fs.existsSync(entry) || fs.realpathSync(entry) !== entry) throw new Error('Personal Nuxt build is missing or redirected')
    const secrets = parse(fs.readFileSync(config))
    const env = serverEnvironment()
    // The API and frontend start outside the checkout. Only Express receives database and signing credentials.
    Object.assign(env, {
        NODE_ENV: 'production', OMNILIST_ENV: 'personal', PORT: '5101', HOST: '127.0.0.1',
        OMNILIST_INSTANCE_ID: secrets.OMNILIST_INSTANCE_ID,
        OMNILIST_SITE_ORIGIN: siteOrigin,
        OMNILIST_COMPANION_ORIGINS: process.env.OMNILIST_COMPANION_ORIGINS ?? '',
        ACCESS_TOKEN_SECRET: secrets.ACCESS_TOKEN_SECRET, REFRESH_TOKEN_SECRET: secrets.REFRESH_TOKEN_SECRET,
        MONGODB_URI: `mongodb://${secrets.OMNILIST_DB_USER}:${secrets.OMNILIST_DB_PASSWORD}@127.0.0.1:${mongoPort}/${database}?replicaSet=omnilist-personal&directConnection=true&retryWrites=true&w=majority`,
    })
    const server = spawn(process.execPath, [path.join(root, 'server', 'index.js')], {cwd: state, env, stdio: 'inherit'})
    const frontend = spawn(process.execPath, [entry], {cwd: state, stdio: 'inherit', env: {
        ...serverEnvironment(), NODE_ENV: 'production', NITRO_HOST: '127.0.0.1', NITRO_PORT: '5100', NUXT_API_PROXY_TARGET: apiOrigin,
    }})
    let stopping = false
    const stop = (code, signal = 'SIGTERM') => {
        if (stopping) return
        stopping = true
        process.exitCode = code
        for (const child of [server, frontend]) if (child.exitCode === null && child.signalCode === null) child.kill(signal)
    }
    for (const child of [server, frontend]) {
        child.on('exit', code => stop(code || 1))
        child.on('error', error => { console.error(error.message); stop(1) })
    }
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop(0, signal))
}

function digest(file) {
    return new Promise((resolve, reject) => {
        const hash = createHash('sha256')
        const input = fs.createReadStream(file)
        input.on('data', chunk => hash.update(chunk))
        input.on('error', reject)
        input.on('end', () => resolve(hash.digest('hex')))
    })
}

async function backup() {
    const target = path.join(state, 'backups')
    fs.mkdirSync(target, {recursive: true, mode: 0o700})
    const file = path.join(target, new Date().toISOString().replace(/[:.]/g, '-') + '.archive.gz')
    const fd = fs.openSync(file + '.partial', 'wx', 0o600)
    try {
        inMongo(['bash', '-ec',
            'exec mongodump --host 127.0.0.1 --username "$MONGO_INITDB_ROOT_USERNAME" --password "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --oplog --archive --gzip'],
        {stdio: ['ignore', fd, 'inherit']})
    } finally { fs.closeSync(fd) }
    fs.renameSync(file + '.partial', file)
    fs.writeFileSync(file + '.sha256', await digest(file) + '\n', {flag: 'wx', mode: 0o600})
    console.log(file)
}

async function rehearse(file) {
    if (!file || !fs.statSync(file).isFile()) throw new Error('Pass a backup archive path')
    if ((await digest(file)) !== fs.readFileSync(file + '.sha256', 'utf8').trim()) throw new Error('Backup checksum mismatch')
    const sandbox = 'omnilist-restore-' + randomUUID()
    const configured = parse(fs.readFileSync(config))
    docker(['run', '-d', '--rm', '--name', sandbox, '--network', 'none', '--tmpfs', '/data/db',
        'mongo:7', 'mongod', '--bind_ip', '127.0.0.1'])
    try {
        await retry(() => docker(['exec', sandbox, ...mongoShell, 'quit(new Mongo("127.0.0.1").getDB("admin").runCommand({ping:1}).ok ? 0 : 1)'],
            {stdio: 'ignore'}), 'Isolated restore sandbox did not become ready')
        const fd = fs.openSync(file, 'r')
        try {
            docker(['exec', '-i', sandbox, 'mongorestore', '--archive', '--gzip', '--oplogReplay', '--stopOnError'],
                {stdio: [fd, 'inherit', 'inherit']})
        } finally { fs.closeSync(fd) }
        docker(['exec', sandbox, ...mongoShell, `
            const restored = new Mongo("127.0.0.1").getDB(${JSON.stringify(database)})
            const marker = restored.omnilistEnvironment.findOne({_id: "environment", mode: "personal", instance: ${JSON.stringify(configured.OMNILIST_INSTANCE_ID)}})
            if (!marker) quit(2)
            printjson(Object.fromEntries(restored.getCollectionNames().sort().map(name => [name, restored.getCollection(name).countDocuments({})])))
        `])
    } finally { docker(['stop', sandbox]) }
}

const [action, file] = process.argv.slice(2)
const run = {start, build, serve, backup, rehearse}[action]
if (!run) {
    console.error('Usage: npm run personal -- start|build|serve|backup|rehearse [archive]')
    process.exitCode = 1
} else Promise.resolve().then(() => run(file)).catch(error => {
    console.error(error.message)
    process.exitCode = 1
})
