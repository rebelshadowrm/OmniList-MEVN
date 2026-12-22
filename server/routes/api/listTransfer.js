const express = require('express')
const authenticateToken = require('../../security/authenticateToken')
const {GameError} = require('../../utils/gameInput')
const transfer = require('../../services/listTransfer')
const {writeCsv} = require('../../utils/listTransferFormats')
const router = express.Router()
const wrap = handler => async (req, res) => {
    try { await handler(req, res) } catch (error) {
        if (error.retryAfter) res.set('Retry-After', String(error.retryAfter))
        res.status(error.status ?? 500).json({message: error.status ? error.message : 'List transfer failed'})
    }
}
router.use(authenticateToken, (req, res, next) => {
    if (!/^[a-f\d]{24}$/i.test(String(req.user?.user?._id ?? ''))) return res.sendStatus(401)
    req.owner = req.user.user._id
    res.set('Cache-Control', 'no-store')
    next()
})
router.get('/export', wrap(async (req, res) => {
    const format = req.query.format ?? 'json'
    const content = await transfer.exportList(req.owner, format)
    res.set('Cache-Control', 'no-store')
    res.attachment(`omnilist-list.${format}`).type(format === 'csv' ? 'text/csv' : 'application/json').send(content)
}))
router.get('/template', (req, res) => res.attachment('omnilist-list-template.csv').type('text/csv').send(writeCsv([])))
router.post('/preview', express.json({limit: '11mb'}), wrap(async (req, res) => {
    res.status(201).json(await transfer.createPreview(req.owner, req.body.content, req.body.format, {scoreFormat: req.body.scoreFormat, mediaType: req.body.mediaType}))
}))
router.get('/:id', wrap(async (req, res) => res.json(transfer.preview(await transfer.getDraft(req.params.id, req.owner)))))
router.post('/:id/resolve-mal', express.json(), wrap(async (req, res) => res.json(await transfer.resolveMal(req.owner, req.params.id))))
router.post('/:id/map', express.json(), wrap(async (req, res) => {
    if (typeof req.body.externalId !== 'string' || req.body.externalId.length > 500) throw new GameError('Invalid catalog ID')
    res.json(await transfer.mapRow(req.owner, req.params.id, req.body.row, req.body.externalId))
}))
router.post('/:id/apply', express.json(), wrap(async (req, res) => res.json(await transfer.applyPreview(req.owner, req.params.id, req.body.rows, req.body.mode))))
module.exports = router
