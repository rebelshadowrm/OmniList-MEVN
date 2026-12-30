const {after, before, test} = require('node:test')
const assert = require('node:assert/strict')
const {once} = require('node:events')
const {createHash, randomUUID} = require('node:crypto')
const express = require('express')
const cookieParser = require('cookie-parser')
const mongoose = require('mongoose')
const {MongoMemoryReplSet} = require('mongodb-memory-server-core')
const User = require('../models/user/user')
const Token = require('../models/tokens')
const Device = require('../models/companionDevice')
const authenticate = require('../security/authenticateToken')
const basePath = '/api/companion/link'
const clientId = 'omnilist-browser'
let mongo, server, origin

before(async () => {
    process.env.ACCESS_TOKEN_SECRET = randomUUID()
    process.env.REFRESH_TOKEN_SECRET = randomUUID()
    delete process.env.OMNILIST_ENV
    mongo = await MongoMemoryReplSet.create({replSet: {count: 1}})
    await mongoose.connect(mongo.getUri('omnilist_device_test'))
    await Promise.all([User.init(), Token.init(), Device.init()])
    const app = express()
    app.use(basePath, require('../routes/api/companionLink'))
    app.use(express.json(), cookieParser())
    for (const name of ['login', 'logout', 'register', 'auth']) app.use('/api/' + name, require('../routes/api/' + name))
    app.get('/website-only', authenticate, (_, res) => res.sendStatus(204))
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    origin = process.env.OMNILIST_SITE_ORIGIN = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
    if (server) await new Promise(resolve => server.close(resolve))
    await mongoose.disconnect()
    await mongo?.stop()
})

async function call(path, {method = 'GET', body, site, cookie, access} = {}) {
    const response = await fetch(origin + path, {method, headers: {
        'Content-Type': 'application/json', ...(site && {Origin: site}), ...(cookie && {Cookie: cookie}),
        ...(access && {Authorization: `Bearer ${access}`}),
    }, ...(body !== undefined && {body: JSON.stringify(body)})})
    return {status: response.status, headers: response.headers,
        data: response.headers.get('content-type')?.includes('json') ? await response.json() : null}
}
const link = (path, options) => call(basePath + path, options)
const post = (path, body, website = {}) => link(path, {...website, method: 'POST', body})
const account = access => link('/account', {access})
const poll = device_code => post('/token', {client_id: clientId, grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code})
const renew = refresh_token => post('/token', {client_id: clientId, grant_type: 'refresh_token', refresh_token})

async function register(email) {
    const body = {email, password: 'test-disposable-password', role: 'ADMIN'}
    const created = await call('/api/register', {method: 'POST', body})
    assert.equal(created.status, 201)
    assert.equal(created.data.role, 'USER')
    assert.equal(created.data.password, undefined)
    const login = await call('/api/login', {method: 'POST', body})
    assert.equal(login.status, 200)
    return {id: created.data._id, access: login.data.accessToken, cookie: login.headers.get('set-cookie').split(';')[0], site: origin}
}

test('device consent, concurrent one-time redemption, rotated refresh and owner-bound revocation', async () => {
    const owner = await register('device.owner@example.test'), other = await register('device.other@example.test')
    const start = await post('/device', {client_id: clientId})
    assert.equal(start.status, 200)
    assert.equal(start.data.verification_uri, origin + '/link')
    assert.equal(start.headers.get('cache-control'), 'private, no-store')
    const {device_code, user_code} = start.data
    assert.equal((await poll(device_code)).data.error, 'slow_down')
    const filter = {deviceCodeHash: createHash('sha256').update(device_code).digest('hex')}
    const enablePoll = () => Device.updateOne(filter, {$set: {nextPoll: new Date(0)}})
    await enablePoll()
    assert.equal((await poll(device_code)).data.error, 'authorization_pending')
    const decision = {user_code: user_code.toLowerCase(), client_id: clientId, decision: 'approve'}
    assert.equal((await post('/verification/decision', decision, {site: origin, access: owner.access})).status, 401)
    assert.equal((await post('/verification/decision', decision, {...owner, site: 'http://127.0.0.1:9'})).status, 403)
    assert.equal((await post('/verification/inspect', {user_code}, owner)).data.name, 'OmniList Browser')
    assert.equal((await post('/verification/decision', {...decision, owner_id: other.id}, owner)).status, 409)
    const approval = await post('/verification/decision', {...decision, owner_id: owner.id}, owner)
    assert.equal(approval.status, 204)
    assert.deepEqual((await link('/sessions', owner)).data.sessions, [])
    assert.equal((await post('/verification/decision', decision, other)).status, 404)
    await enablePoll()
    const exchanged = await Promise.all([poll(device_code), poll(device_code)])
    assert.deepEqual(exchanged.map(row => row.status).sort(), [200, 400])
    const grant = exchanged.find(row => row.status === 200)
    assert.equal(grant.headers.get('set-cookie'), null)
    assert.equal((await account(grant.data.access_token)).data.id, owner.id)
    assert.equal((await call('/website-only', {access: grant.data.access_token})).status, 403)
    const renewed = await renew(grant.data.refresh_token)
    assert.equal(renewed.status, 200)
    assert.equal((await renew(grant.data.refresh_token)).status, 400)
    const {id} = (await link('/sessions', owner)).data.sessions[0]
    assert.equal(approval.headers.get('x-omnilist-session'), id)
    assert.equal((await link('/sessions/' + id, {...other, method: 'DELETE'})).status, 404)
    assert.equal((await call('/api/logout', {...owner, method: 'DELETE'})).status, 204)
    assert.equal((await call('/website-only', {access: owner.access})).status, 403)
    assert.equal((await account(renewed.data.access_token)).status, 200)
    assert.equal((await post('/revoke', {}, {access: renewed.data.access_token})).status, 204)
    assert.equal((await account(grant.data.access_token)).status, 403)
    assert.equal((await renew(renewed.data.refresh_token)).status, 400)
})

test('personal mode never returns development password-reset tokens', async () => {
    const environment = {
        OMNILIST_ENV: process.env.OMNILIST_ENV,
        NODE_ENV: process.env.NODE_ENV,
        OMNILIST_DEV_RESET_TOKENS: process.env.OMNILIST_DEV_RESET_TOKENS,
    }
    Object.assign(process.env, {OMNILIST_ENV: 'personal', NODE_ENV: 'dev', OMNILIST_DEV_RESET_TOKENS: '1'})
    try {
        const result = await call('/api/auth/forgot-password', {method: 'POST', body: {email: 'device.owner@example.test'}})
        assert.equal(result.status, 503)
        assert.equal(result.data.resetToken, undefined)
    } finally {
        for (const [key, value] of Object.entries(environment)) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
        }
    }
})
