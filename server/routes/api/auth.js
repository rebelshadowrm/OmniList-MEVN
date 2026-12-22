const express = require('express')
const bcrypt = require('bcrypt')
const jwt = require('jsonwebtoken')
const {randomUUID} = require('node:crypto')
const UserModel = require('../../models/user/user')
const PasswordResetTokenModel = require('../../models/passwordResetToken')
const {generateAccessToken, readRefreshSession, revokeRefreshToken} = require('../../security/authenticateUser')
const {clearRefreshCookie, readRefreshToken} = require('../../utils/authCookies')
const authenticateToken = require('../../security/authenticateToken')

const {ownerAccount} = require('../../utils/accountResponses')
const router = express.Router()

router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next() })

router.get('/session', async (req, res, next) => {
    const session = await readRefreshSession(readRefreshToken(req))
    if (session) return res.json({user: ownerAccount(session.user), accessToken: generateAccessToken(session.user, {websiteSessionId: session.sessionId})})
    const token = authenticateToken.bearer(req)

    if (!token) {
        return res.status(200).send({
            user: null,
            accessToken: null,
        })
    }

    return authenticateToken(req, res, () => UserModel.findById(req.user.user._id)
        .then(user => res.json({user: user ? ownerAccount(user) : null, accessToken: user ? token : null})).catch(next))
})

router.post('/forgot-password', async (req, res) => {
    if (process.env.OMNILIST_ENV === 'personal' || process.env.NODE_ENV !== 'dev' || process.env.OMNILIST_DEV_RESET_TOKENS !== '1') {
        return res.status(503).json({message: 'Password reset delivery is unavailable'})
    }
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : ''

    if (!email) {
        return res.status(400).send({message: 'Email is required'})
    }

    const user = await UserModel.findOne({email})

    if (user) {
        const resetToken = jwt.sign({
            userId: `${user._id}`,
            purpose: 'password-reset',
        }, process.env.REFRESH_TOKEN_SECRET, {
            expiresIn: '1h', jwtid: randomUUID(),
        })

        await PasswordResetTokenModel.deleteMany({user: user._id, usedAt: {$exists: false}})
        await PasswordResetTokenModel.create({
            user: user._id,
            tokenHash: PasswordResetTokenModel.hashToken(resetToken),
            expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        })

        const response = {
            message: 'If an account exists for that email, a reset token has been issued.',
        }

        response.resetToken = resetToken

        return res.status(202).send(response)
    }

    return res.status(202).send({
        message: 'If an account exists for that email, a reset token has been issued.',
    })
})

router.post('/reset-password', async (req, res) => {
    const {token, password} = req.body ?? {}
    if (typeof token !== 'string' || !token || token.length > 4096 || typeof password !== 'string'
        || password.trim().length < 8 || Buffer.byteLength(password) > 72) {
        return res.status(400).send({message: 'Token and password are required'})
    }

    const tokenHash = PasswordResetTokenModel.hashToken(token)
    const resetToken = await PasswordResetTokenModel.findOne({
        tokenHash,
        usedAt: {$exists: false},
        expiresAt: {$gt: new Date()},
    })

    if (!resetToken) {
        return res.status(400).send({message: 'Reset token is invalid or expired'})
    }

    let payload
    try {
        payload = jwt.verify(token, process.env.REFRESH_TOKEN_SECRET, {algorithms: ['HS256']})
    } catch (err) {
        return res.status(400).send({message: 'Reset token is invalid or expired'})
    }

    if (payload?.purpose !== 'password-reset' || payload.userId !== String(resetToken.user)) {
        return res.status(400).send({message: 'Reset token is invalid or expired'})
    }

    const hash = await bcrypt.hash(password, 10)
    const consumed = await PasswordResetTokenModel.updateOne({_id: resetToken._id, usedAt: {$exists: false}, expiresAt: {$gt: new Date()}},
        {$set: {usedAt: new Date()}})
    if (!consumed.modifiedCount) return res.status(400).json({message: 'Reset token is invalid or expired'})
    await UserModel.updateOne({_id: resetToken.user}, {$set: {password: hash}, $inc: {sessionVersion: 1}})

    return res.status(200).send({message: 'Password reset successful'})
})

router.delete('/session', async (req, res) => {
    await revokeRefreshToken(readRefreshToken(req))
    clearRefreshCookie(res)
    res.sendStatus(204)
})

module.exports = router
