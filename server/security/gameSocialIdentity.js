const {resolveGamePayload} = require('../services/gameCatalog')
const {gameRef} = require('../utils/gameInput')

// Apply before existing social writes so untrusted source references resolve to
// the same stored identity. Preserve existing non-game behavior.
module.exports = async function gameSocialIdentity(req, res, next) {
    try {
        const game = await resolveGamePayload(req.body)
        if (game) Object.assign(req.body, {catalogEntityId: game._id, mediaType: 'GAME', source: 'OMNILIST', sourceId: String(game._id), subjectId: String(game._id), entityRef: gameRef(game._id), user: req.user?.user?._id, subject: game.overrides?.title || game.title})
        next()
    } catch (error) { res.status(error.status ?? 500).json({message: error.status ? error.message : 'Unable to resolve game'}) }
}
