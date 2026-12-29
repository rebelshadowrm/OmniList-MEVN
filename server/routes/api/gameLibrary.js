const express = require('express')
const authenticateToken = require('../../security/authenticateToken')
const Item = require('../../models/mediaListItem')
const personalFields = '+notes +personalTags +installedVersion +playedVersion +savedVersion +companion'
const User = require('../../models/user/user')
const {requireGame, requireCurrentGame, Source, gameDetail, writeEnrolledGame} = require('../../services/gameCatalog')
const {GameError, gameRef, libraryPatch} = require('../../utils/gameInput')
const {wrap, owner} = require('./games')
const router = express.Router()
const trackingFields = new Set(['status', 'rating', 'progress', 'notes', 'personalTags',
    'following', 'installedVersion', 'playedVersion', 'savedVersion'])

function ownerState(item) {
    if (!item) return null
    const {companion, ...state} = item
    return {...state, following: companion?.following ?? false}
}
router.use(authenticateToken)
router.use((req, res, next) => { res.set('Cache-Control', 'private, no-store'); next() })
router.use((req, res, next) => /^[a-f\d]{24}$/i.test(String(owner(req) ?? '')) ? next() : res.sendStatus(401))
router.get('/games/:entityId/favorite', wrap(async (req, res) => {
    const game = await requireGame(req.params.entityId)
    res.json({favorite: !!await User.exists({_id: owner(req), 'userProfile.favorites.mediaFavorites.media.entityRef.key': gameRef(game._id).key})})
}))
router.get('/games/:entityId', wrap(async (req, res) => {
    const game = await requireGame(req.params.entityId)
    res.json(ownerState(await Item.findOne({user: owner(req), catalogEntityId: game._id}).select(personalFields).lean()))
}))
router.put('/games/:entityId', wrap(async (req, res) => {
    const game = await requireCurrentGame(req.params.entityId)
    const sources = await Source.find({entityId: game._id}).select('_id').lean()
    const body = req.body
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !trackingFields.has(key))) {
        throw new GameError('Invalid game tracking fields')
    }
    const patch = libraryPatch(body, sources.map(s => s._id))
    if (patch.status !== undefined) patch['companion.statusChosen'] = true
    if (body.following !== undefined) {
        if (typeof body.following !== 'boolean') throw new GameError('Following must be a boolean')
        patch['companion.following'] = body.following
    }
    const clearInstallation = patch.installedVersion === null
    if (clearInstallation) delete patch.installedVersion
    const upsert = Object.keys(patch).length > 0
    if (!upsert && !clearInstallation) throw new GameError('No game tracking fields supplied')
    patch.updatedAt = new Date()
    const update = {$set: patch, ...(clearInstallation && {$unset: {installedVersion: ''}})}
    const defaults = {title: game.overrides?.title || game.title, source: 'OMNILIST', mediaType: 'GAME', externalId: String(game._id), sourceId: String(game._id), entityRef: gameRef(game._id), status: 'planning', progress: 0, rating: -1, progressTotal: 100, totalEpisodes: 100, progressUnit: 'percent'}
    for (const key of Object.keys(patch)) delete defaults[key]
    const query = {user: owner(req), catalogEntityId: game._id}
    const save = insert => writeEnrolledGame(game,session =>
        Item.findOneAndUpdate(query,{...update,...(insert && {$setOnInsert:defaults})},
            {session,upsert:insert,new:true,runValidators:true}).select(personalFields).lean())
    let item
    try {
        item = await save(upsert)
    } catch (error) {
        if (error.code !== 11000) throw error
        item = await save(false)
    }
    res.json(ownerState(item))
}))
router.delete('/games/:entityId', wrap(async (req, res) => {
    const game = await requireCurrentGame(req.params.entityId)
    await writeEnrolledGame(game,session=>Item.deleteOne({user:owner(req),catalogEntityId:game._id},{session}))
    res.sendStatus(204)
}))
router.put('/games/:entityId/favorite', wrap(async (req, res) => {
    const current = await requireCurrentGame(req.params.entityId)
    const game = await gameDetail(req.params.entityId, {refresh: false})
    const key = game.entityRef.key
    if (req.body.favorite === true) {
        const media = {id: game.id, catalogEntityId: game.id, mediaType: 'GAME', source: 'OMNILIST', entityRef: game.entityRef, title: game.title, coverImage: {large: ''}}
        await writeEnrolledGame(current,session=>User.updateOne(
            {_id:owner(req),'userProfile.favorites.mediaFavorites.media.entityRef.key':{$ne:key}},
            {$push:{'userProfile.favorites.mediaFavorites':{media}}},{session}))
    } else if (req.body.favorite === false) {
        await writeEnrolledGame(current,session=>User.updateOne({_id:owner(req)},
            {$pull:{'userProfile.favorites.mediaFavorites':{'media.entityRef.key':key}}},{session}))
    } else return res.status(400).json({message: 'favorite must be a boolean'})
    res.json({favorite: req.body.favorite})
}))
module.exports = router
