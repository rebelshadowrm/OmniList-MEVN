let ready = false
const validOrigin = require('../utils/companionSiteOrigin')

const available = () => ready
const requiresActivation = () => process.env.NODE_ENV === 'production' && process.env.OMNILIST_ENV !== 'personal'

async function initialize(connection) {
    ready = false
    if (requiresActivation() && process.env.OMNILIST_COMPANION_ENABLED !== '1') return
    if (!validOrigin()) return
    try {
        const hello = await connection.db.command({hello: 1})
        if (!hello.setName && hello.msg !== 'isdbgrid') throw new Error('Companion requires MongoDB transaction support')
        const models = [
            require('../models/catalogEntity'), require('../models/entitySource'), require('../models/mediaListItem'),
            require('../models/websiteSession'), require('../models/listImport'),
            require('../models/companionDevice'), require('../models/readingBatch'), require('../models/readingBatch').Candidate,
            require('../models/readingProviderCooldown'), require('../models/readingMaintainerReview'),
            require('../models/gameRefreshBatch'), require('../models/gameRefreshJob'),
            require('../models/discovery').Observation,
            ...Object.values(require('../models/companion')),
        ]
        await Promise.all(models.map(model => model.createIndexes()))
        const session = connection.client.startSession()
        try {
            const {Account} = require('../models/companion')
            await session.withTransaction(() => Account.findOne().select('_id').session(session).lean().exec())
        } finally {
            await session.endSession()
        }
        ready = true
    } catch (error) {
        console.error('Companion readiness failed:', error.code ?? error.message)
    }
}

function requireReady(req, res, next) {
    if (!requiresActivation() || available()) return next()
    res.status(503).set('Cache-Control', 'no-store').json({code: 'companion_unavailable', message: 'Shared account sync is unavailable'})
}

module.exports = {available, initialize, requireReady}
