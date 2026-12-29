const jwt = require('jsonwebtoken')
const companionSecret = require('./companionSignatures')
const User = require('../models/user/user')
const Device = require('../models/companionDevice')
const Token = require('../models/tokens')
const WebsiteSession = require('../models/websiteSession')

const bearer = req => /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1]

async function authenticate(req, res, next, allowCompanion) {
    const token = bearer(req)
    if (!token) return res.status(401).json({code: 'unauthorized', message: 'Bearer access token required'})
    const forbidden = () => res.status(403).json({code: 'invalid_session', message: 'Invalid or expired access token'})
    let payload
    try {
        const device = allowCompanion && jwt.decode(token)?.purpose === 'companion-access'
        payload = jwt.verify(token, device ? companionSecret() : process.env.ACCESS_TOKEN_SECRET, {algorithms: ['HS256']})
    } catch { return forbidden() }
    const companion = allowCompanion && payload?.purpose === 'companion-access'
    if (typeof payload?.user?._id !== 'string' || !/^[a-f\d]{24}$/i.test(payload.user._id)
        || (payload.purpose && payload.purpose !== 'access' && !companion)) return forbidden()
    try {
        // Pre-upgrade access tokens expire after 15 minutes. Personal mode only accepts scoped tokens.
        if (payload.purpose || process.env.OMNILIST_ENV === 'personal') {
            const fields = 'role status sessionVersion userName'
            const palette = allowCompanion && req.path === '/sync' && req.query?.palette === '1'
            const user = await User.findById(payload.user._id)
                .select(palette ? fields + ' userPreferences.themes.profileTheme' : fields).lean()
            if (!user || (user.status ?? 'OK') !== 'OK' || (!companion && payload.purpose !== 'access')
                || (user.sessionVersion ?? 0) !== payload.sessionVersion) return forbidden()
            if (companion) {
                if (typeof payload.deviceSessionId !== 'string' || !/^[a-f\d]{24}$/i.test(payload.deviceSessionId)) return forbidden()
                req.companionSession = await Device.findOne({_id: payload.deviceSessionId, owner: user._id, state: 'active',
                    sessionVersion: payload.sessionVersion, expiresAt: {$gt: new Date()}}).select('clientId').lean()
                if (!req.companionSession) return forbidden()
            } else if (payload.websiteSessionId !== undefined) {
                if (typeof payload.websiteSessionId !== 'string' || !/^[a-f\d]{24}$/i.test(payload.websiteSessionId)
                    || (!await WebsiteSession.exists({_id: payload.websiteSessionId, expiresAt: {$gt: new Date()}})
                        && !await Token.exists({_id: payload.websiteSessionId, createdAt: {$gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)}}))) return forbidden()
            }
            payload.user.role = companion ? 'USER' : user.role
            payload.user.status = user.status
            req.account = user
        }
        // An in-flight form may outlive the Website account that opened it.
        // The header can only restrict the owner already proved by the bearer.
        const expectedOwner = req.headers['x-omnilist-owner']
        if (expectedOwner !== undefined && expectedOwner !== payload.user._id) {
            return res.status(409).json({code:'account_changed',message:'Account changed. Reload before continuing.'})
        }
        req.user = payload
        next()
    } catch (error) { next(error) }
}

module.exports = (req, res, next) => authenticate(req, res, next, false)
module.exports.withCompanion = (req, res, next) => authenticate(req, res, next, true)
module.exports.bearer = bearer
