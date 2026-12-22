const express = require('express')
const {revokeRefreshToken} = require('../../security/authenticateUser')
const {clearRefreshCookie, readRefreshToken} = require('../../utils/authCookies')
const router = express.Router()

router.delete('/', async (req, res) => {
    await revokeRefreshToken(readRefreshToken(req))
    clearRefreshCookie(res)
    res.sendStatus(204)
})

module.exports = router
