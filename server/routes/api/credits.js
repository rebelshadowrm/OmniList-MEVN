const router = require('express').Router()
const {anilistProfile, tmdbPerson, tmdbCharacter, catalogError} = require('../../utils/creditProfiles')

router.use((req, res, next) => { res.set('Cache-Control', 'private, no-store'); next() })
router.use((req, res, next) => {
    if (req.query.mature === undefined || req.query.mature === 'hide') return next()
    return res.status(403).send({message: 'Mature profiles are unavailable.', code: 'MATURE_CONFIRMATION_REQUIRED'})
})

function failure(res, err) {
    const status = [400, 403, 404, 429].includes(err.status) ? err.status : 502
    const message = status === 502 ? 'Could not load this profile. Please try again.' : err.message
    return res.status(status).send({message, code: err.code})
}

router.get('/tmdb/character/:mediaType/:mediaId/:id', async (req, res) => {
    try { return res.send(await tmdbCharacter(req.params.mediaType, req.params.mediaId, req.params.id)) }
    catch (err) { return failure(res, err) }
})

router.get('/:provider/:kind/:id', async (req, res) => {
    try {
        const options = {page: req.query.page ?? 1}
        if (req.params.provider === 'anilist') return res.send(await anilistProfile(req.params.kind, req.params.id, options))
        if (req.params.provider === 'tmdb' && req.params.kind === 'person') return res.send(await tmdbPerson(req.params.id, options))
        throw catalogError('Unsupported profile provider or type.', 400)
    } catch (err) { return failure(res, err) }
})

module.exports = router
