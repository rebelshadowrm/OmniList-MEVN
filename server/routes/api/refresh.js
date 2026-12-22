const express = require('express')
const router = express.Router()
const dotenv = require('dotenv')
dotenv.config()
const {generateAccessToken, readRefreshSession} = require('../../security/authenticateUser')
const {readRefreshToken} = require('../../utils/authCookies')

router.post('/', async (req, res) => {
    res.set('Cache-Control', 'no-store')
    const refreshToken = readRefreshToken(req)
    if (refreshToken == null) return res.sendStatus(401)
    const session = await readRefreshSession(refreshToken)
    if (!session) return res.sendStatus(403)
    res.json({accessToken: generateAccessToken(session.user, {websiteSessionId: session.sessionId})})
})

module.exports = router
