const express = require('express')
const cookieParser = require('cookie-parser')
const {createHash, randomBytes, randomInt} = require('node:crypto')
const Device = require('../../models/companionDevice')
const User = require('../../models/user/user')
const {generateAccessToken, refreshAccount} = require('../../security/authenticateUser')
const authenticateToken = require('../../security/authenticateToken')
const {readWebsiteRefreshToken} = require('../../utils/authCookies')
const siteOrigin = require('../../utils/companionSiteOrigin')

const router = express.Router()
const clients = {'omnilist-browser': 'OmniList Browser', 'omnilist-desktop': 'OmniList Desktop'}
const symbols = 'BCDFGHJKLMNPQRSTVWXYZ23456789'
const lifetime = 600
const sessionLifetime = 30 * 24 * 60 * 60 * 1000
const baseInterval = 5
const scope = 'companion.catalog companion.tracking'
const deviceGrant = 'urn:ietf:params:oauth:grant-type:device_code'
const hash = value => createHash('sha256').update(value).digest('hex')
const secret = () => randomBytes(32).toString('base64url')
const isSecret = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)
const isClient = value => typeof value === 'string' && Object.hasOwn(clients, value)
const error = (res, status, code) => res.status(status).json({error: code})

function rateLimit({max, key}) {
    const attempts = new Map()
    let windowEnds = 0
    return (req, res, next) => {
        const now = Date.now()
        if (now >= windowEnds) {
            attempts.clear()
            windowEnds = now + 60000
        }
        const id = key(req)
        const count = attempts.get(id) ?? 0
        if (count >= max || (attempts.size >= 1024 && !count)) {
            res.set('Retry-After', String(Math.ceil((windowEnds - now) / 1000)))
            return error(res, 429, 'rate_limited')
        }
        attempts.set(id, count + 1)
        next()
    }
}

const normalizedCode = value => typeof value === 'string' && value.length <= 16
    ? value.toUpperCase().replace(/[- ]/g, '') : ''
const validCode = new RegExp(`^[${symbols}]{10}$`)
const publicSession = row => ({id: String(row._id), client_id: row.clientId, name: clients[row.clientId],
    connected_at: row.connectedAt, expires_at: row.expiresAt})

router.use((req, res, next) => {
    res.set({'Cache-Control': 'private, no-store', Pragma: 'no-cache', 'Referrer-Policy': 'no-referrer'})
    req.linkOrigin = siteOrigin()
    if (!req.linkOrigin) return error(res, 503, 'linking_unavailable')
    next()
}, express.urlencoded({extended: false, limit: '4kb'}), express.json({limit: '4kb'}), cookieParser())

router.post('/device', rateLimit({max: 20, key: req => req.ip}), async (req, res) => {
    if (!isClient(req.body?.client_id) || Object.keys(req.body).length !== 1) return error(res, 400, 'invalid_client')
    const deviceCode = secret()
    const code = Array.from({length: 10}, () => symbols[randomInt(symbols.length)]).join('')
    const now = Date.now()
    await Device.create({clientId: req.body.client_id, state: 'pending', userCodeHash: hash(code), deviceCodeHash: hash(deviceCode),
        interval: baseInterval, nextPoll: new Date(now + baseInterval * 1000), expiresAt: new Date(now + lifetime * 1000)})
    res.json({device_code: deviceCode, user_code: `${code.slice(0, 5)}-${code.slice(5)}`, verification_uri: `${req.linkOrigin}/link`,
        expires_in: lifetime, interval: baseInterval})
})

async function websiteSession(req, res, next) {
    const origin = req.get('Origin')
    if ((origin && origin !== req.linkOrigin) || (req.method !== 'GET' && origin !== req.linkOrigin)) return error(res, 403, 'invalid_origin')
    req.websiteUser = await refreshAccount(readWebsiteRefreshToken(req))
    if (!req.websiteUser) return error(res, 401, 'website_sign_in_required')
    next()
}

router.use('/verification', websiteSession, rateLimit({max: 12, key: req => String(req.websiteUser._id)}))
router.post('/verification/inspect', async (req, res) => {
    const code = normalizedCode(req.body?.user_code)
    const row = validCode.test(code) && await Device.findOne({userCodeHash: hash(code), state: 'pending', expiresAt: {$gt: new Date()}}).select('clientId').lean()
    if (!row) return error(res, 404, 'invalid_or_expired_code')
    res.json({client_id: row.clientId, name: clients[row.clientId], scope})
})

router.post('/verification/decision', async (req, res) => {
    const {user_code, client_id, decision} = req.body ?? {}
    const code = normalizedCode(user_code)
    if (!validCode.test(code) || !isClient(client_id) || !['approve', 'deny'].includes(decision)) return error(res, 400, 'invalid_request')
    const user = req.websiteUser
    const approved = decision === 'approve'
    if (req.body.owner_id !== undefined && req.body.owner_id !== String(user._id)) return error(res, 409, 'account_changed')
    const result = await Device.findOneAndUpdate({userCodeHash: hash(code), clientId: client_id, state: 'pending', expiresAt: {$gt: new Date()}}, {
        $set: approved ? {state: 'approved', owner: user._id, sessionVersion: user.sessionVersion ?? 0} : {state: 'denied'},
        $unset: {userCodeHash: ''},
    }).select('_id').lean()
    if (!result) return error(res, 404, 'invalid_or_expired_code')
    // The same public row ID appears in /sessions only after the app collects its grant.
    if (approved) res.set('X-OmniList-Session', String(result._id))
    res.sendStatus(204)
})

async function liveOwner(row) {
    const user = await User.findById(row.owner).select('status sessionVersion').lean()
    return user?.status === 'OK' && (user.sessionVersion ?? 0) === row.sessionVersion ? user : null
}

function issueTokens(res, user, row, refreshToken) {
    res.json({access_token: generateAccessToken(user, {deviceSessionId: row._id}), token_type: 'Bearer', expires_in: 900,
        refresh_token: refreshToken, scope})
}

router.post('/token', rateLimit({max: 90, key: req => req.ip}), async (req, res) => {
    const {client_id, grant_type, device_code, refresh_token} = req.body ?? {}
    if (!isClient(client_id)) return error(res, 400, 'invalid_client')
    const now = new Date()
    const refreshToken = secret()
    if (grant_type === 'refresh_token') {
        if (!isSecret(refresh_token)) return error(res, 400, 'invalid_grant')
        const filter = {clientId: client_id, refreshHash: hash(refresh_token), state: 'active', expiresAt: {$gt: now}}
        const row = await Device.findOne(filter).lean()
        const user = row && await liveOwner(row)
        if (!user || !(await Device.updateOne({...filter, _id: row._id}, {$set: {refreshHash: hash(refreshToken)}})).modifiedCount) {
            return error(res, 400, 'invalid_grant')
        }
        return issueTokens(res, user, row, refreshToken)
    }
    if (grant_type !== deviceGrant) return error(res, 400, 'unsupported_grant_type')
    if (!isSecret(device_code)) return error(res, 400, 'invalid_grant')
    const filter = {clientId: client_id, deviceCodeHash: hash(device_code), expiresAt: {$gt: now}}
    const row = await Device.findOne(filter).lean()
    if (!row) return error(res, 400, 'expired_token')
    if (row.state === 'denied') return error(res, 400, 'access_denied')
    const current = {...filter, _id: row._id, state: row.state, nextPoll: row.nextPoll}
    if (row.nextPoll > now) {
        const interval = row.interval + 5
        await Device.updateOne(current, {$set: {interval, nextPoll: new Date(+now + interval * 1000)}})
        return error(res, 400, 'slow_down')
    }
    if (row.state === 'pending') {
        await Device.updateOne(current, {$set: {nextPoll: new Date(+now + row.interval * 1000)}})
        return error(res, 400, 'authorization_pending')
    }
    const user = await liveOwner(row)
    if (!user) return error(res, 400, 'access_denied')
    const updated = await Device.updateOne(current, {$set: {state: 'active', connectedAt: now,
        refreshHash: hash(refreshToken), expiresAt: new Date(+now + sessionLifetime)}, $unset: {deviceCodeHash: '', interval: '', nextPoll: ''}})
    if (!updated.modifiedCount) return error(res, 400, 'expired_token')
    issueTokens(res, user, row, refreshToken)
})

router.get('/account', authenticateToken.withCompanion, (req, res) => {
    if (!req.companionSession) return error(res, 403, 'companion_session_required')
    res.json({id: String(req.account._id), username: req.account.userName, client_id: req.companionSession.clientId, scope})
})

router.post('/revoke', authenticateToken.withCompanion, async (req, res) => {
    if (!req.companionSession) return error(res, 403, 'companion_session_required')
    await Device.updateOne({_id: req.companionSession._id, owner: req.account._id, state: 'active'}, {$set: {state: 'revoked'}, $unset: {refreshHash: ''}})
    res.sendStatus(204)
})

router.get('/sessions', websiteSession, async (req, res) => {
    const user = req.websiteUser
    const sessions = await Device.find({owner: user._id, state: 'active', sessionVersion: user.sessionVersion ?? 0, expiresAt: {$gt: new Date()}})
        .select('clientId connectedAt expiresAt').sort({connectedAt: -1}).lean()
    res.json({sessions: sessions.map(publicSession)})
})
router.delete('/sessions/:id', websiteSession, async (req, res) => {
    if (!/^[a-f\d]{24}$/i.test(req.params.id)) return error(res, 404, 'session_not_found')
    const result = await Device.updateOne({_id: req.params.id, owner: req.websiteUser._id, state: 'active'},
        {$set: {state: 'revoked'}, $unset: {refreshHash: ''}})
    if (!result.modifiedCount) return error(res, 404, 'session_not_found')
    res.sendStatus(204)
})

router.use((req, res) => error(res, 404, 'not_found'))
router.use((err, req, res, next) => {
    if (err.type === 'entity.too.large') return error(res, 413, 'invalid_request')
    if (err.type === 'entity.parse.failed') return error(res, 400, 'invalid_request')
    console.error('Companion linking failed:', err.name, err.code ?? '')
    error(res, 500, 'linking_failed')
})

module.exports = router
