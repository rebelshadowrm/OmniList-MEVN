const dotenv = require("dotenv")
const jwt = require('jsonwebtoken')
const bcrypt = require('bcrypt')
const {randomUUID, createHash} = require('node:crypto')
const UserModel = require('../models/user/user')
const TokenModel = require('../models/tokens')
const WebsiteSession = require('../models/websiteSession')
const companionSecret = require('./companionSignatures')
const {loginAccount} = require('../utils/accountResponses')
const {setRefreshCookie} = require('../utils/authCookies')
dotenv.config()

async function authenticateUser(req, res) {
    const {email, password} = req.body ?? {}
    res.set('Cache-Control', 'no-store')
    if (typeof email !== 'string' || email.length > 254 || typeof password !== 'string' || password.length > 1024) {
        return res.status(400).send('Email and password are required')
    }
    const user = await UserModel.findOne({email: email.trim() === email.trim().toLowerCase() ? email.trim() : {$in: [email.trim(), email.trim().toLowerCase()]}}).select('+password')
    if (!user || !await bcrypt.compare(password, user.password) || user.status !== 'OK') {
        return res.status(400).send('Invalid email or password')
    }
    const {refreshToken, sessionId} = await generateRefreshToken(user)
    const accessToken = generateAccessToken(user, {websiteSessionId: sessionId})
    setRefreshCookie(res, refreshToken)
    res.json({accessToken, ...(req.get('X-OmniList-Session') !== 'cookie' && {refreshToken}), user: loginAccount(user)})
}

function generateAccessToken(user, {deviceSessionId, websiteSessionId} = {}) {
    // Use current account attributes at verification time.
    return jwt.sign({user: {_id: String(user._id)}, purpose: deviceSessionId ? 'companion-access' : 'access',
        ...(deviceSessionId && {deviceSessionId: String(deviceSessionId)}), ...(websiteSessionId && {websiteSessionId: String(websiteSessionId)}),
        sessionVersion: user.sessionVersion ?? 0},
        deviceSessionId ? companionSecret() : process.env.ACCESS_TOKEN_SECRET, {expiresIn: '15m'})
}

async function generateRefreshToken(user) {
    const refreshToken = jwt.sign({user: {_id: String(user._id)}, purpose: 'refresh', sessionVersion: user.sessionVersion ?? 0},
        process.env.REFRESH_TOKEN_SECRET, {expiresIn: '30d', jwtid: randomUUID()})
    const session = await WebsiteSession.create({refreshTokenHash: tokenHash(refreshToken), expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)})
    return {refreshToken, sessionId: session._id}
}

const tokenHash = token => createHash('sha256').update(token).digest('hex')
const validRefresh = token => typeof token === 'string' && token.length > 0 && token.length <= 4096

async function revokeRefreshToken(token) {
    if (!validRefresh(token)) return
    const deleted = await WebsiteSession.deleteOne({refreshTokenHash: tokenHash(token)})
    if (!deleted.deletedCount) await TokenModel.deleteOne({refreshToken: token})
}

async function readRefreshSession(refreshToken) {
    if (!validRefresh(refreshToken)) return null
    let payload
    try { payload = jwt.verify(refreshToken, process.env.REFRESH_TOKEN_SECRET, {algorithms: ['HS256']}) } catch { return null }
    if (typeof payload?.user?._id !== 'string' || !/^[a-f\d]{24}$/i.test(payload.user._id)
        || (payload.purpose && payload.purpose !== 'refresh')
        || (!payload.purpose && process.env.OMNILIST_ENV === 'personal')) return null
    const session = payload.purpose
        ? await WebsiteSession.findOne({refreshTokenHash: tokenHash(refreshToken), expiresAt: {$gt: new Date()}}).select('_id').lean()
        : await TokenModel.findOne({refreshToken, createdAt: {$gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)}}).select('_id').lean()
    if (!session) return null
    const user = await UserModel.findById(payload.user._id)
    return user?.status === 'OK' && (user.sessionVersion ?? 0) === (payload.sessionVersion ?? 0) ? {user, sessionId: session._id} : null
}

const refreshAccount = async refreshToken => (await readRefreshSession(refreshToken))?.user ?? null

module.exports = {authenticateUser, generateAccessToken, refreshAccount, readRefreshSession, revokeRefreshToken}
