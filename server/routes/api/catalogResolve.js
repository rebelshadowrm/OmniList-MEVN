const express = require('express')
const authenticateToken = require('../../security/authenticateToken')
const companionAccount = require('../../security/companionAccount')
const {ApiError} = require('../../utils/companionInput')
const {resolve} = require('../../services/catalogResolve')
const {requireRevision} = require('../../services/savedWorkCapabilities')

const router = express.Router()
router.post('/resolve', (req, res, next) => {
    res.set('Cache-Control', 'private, no-store')
    res.set('Referrer-Policy', 'no-referrer')
    next()
}, authenticateToken.withCompanion, companionAccount, express.json({limit: '24kb'}), async (req, res) => {
    if (req.body?.allowProviders === true) requireRevision()
    res.json(await resolve(String(req.account._id), req.body))
})

router.use((error, req, res, next) => {
    if (error instanceof ApiError) return res.status(error.status).json({code: error.code, message: error.message})
    if (error.type === 'entity.too.large') return res.status(413).json({code: 'body_too_large', message: 'Resolution request exceeds 24 KB'})
    if (error.type === 'entity.parse.failed') return res.status(400).json({code: 'invalid_request', message: 'Invalid resolution JSON'})
    if (error.code === 50) return res.status(503).json({code: 'resolution_busy', message: 'Catalog resolution timed out. Retry with fewer items.'})
    console.error('Catalog resolution failed:', error.name, error.code ?? '')
    res.status(500).json({code: 'internal_error', message: 'Catalog resolution failed'})
})

module.exports = router
