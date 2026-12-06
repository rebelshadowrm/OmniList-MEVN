const express = require('express')
const dotenv = require("dotenv")
dotenv.config()
const MediaListItemModel = require('../../models/mediaListItem')
const authenticateToken = require("../../security/authenticateToken");
const {entityRefFromPayload, entityRefQuery, normalizeDomain, normalizeExternalId, normalizeProvider} = require('../../utils/entityRef')

const {publicLibraryResult} = require('../../utils/gameVisibility')
const router = express.Router()

// Private game fields are excluded by the schema on all legacy reads. Legacy
// mutation endpoints also require ownership and cannot mutate canonical games.
router.use(authenticateToken, async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store')
    if (!['POST', 'PUT', 'DELETE'].includes(req.method)) return next()
    const owner = req.user?.user?._id
    if (!owner) return res.sendStatus(401)
    if (req.method === 'POST') {
        if (req.body.user && String(req.body.user) !== String(owner)) return res.sendStatus(403)
        if (['GAME', 'VN', 'AVN'].includes(String(req.body.mediaType).toUpperCase()) || req.body.entityRef?.provider === 'OMNILIST') return res.status(400).json({message: 'Use the game library endpoint'})
        req.body.user = owner
    } else {
        const first = req.path.split('/')[1]
        if (req.method === 'PUT' && first !== String(owner)) return res.sendStatus(403)
        if (req.method === 'PUT' && (req.path.split('/')[2] === 'GAME' || req.body.entityRef?.provider === 'OMNILIST' || req.body.catalogEntityId)) return res.status(400).json({message: 'Use the game library endpoint'})
        if (req.method === 'DELETE') {
            if (!/^[a-f\d]{24}$/i.test(first)) return res.sendStatus(400)
            const item = await MediaListItemModel.findOne({_id: first, user: owner})
            if (!item) return res.sendStatus(404)
        }
    }
    next()
})

const defaultMediaType = 'ANIME'
const defaultSource = 'ANILIST'
const libraryVisibility = (req, owner) => req.user.user._id === owner ? {} : {companionPrivate: {$ne: true}}

function normalizeMediaType(mediaType) {
    return `${mediaType ?? defaultMediaType}`.toUpperCase()
}

function normalizeSource(source) {
    return `${source ?? defaultSource}`.toUpperCase()
}

function mediaIdFromBody(body) {
    return body?.mediaId ?? body?.animeId ?? body?.externalId ?? body?.sourceId
}

function progressTotalFromBody(body) {
    return body?.progressTotal ?? body?.totalEpisodes
}

function mediaFindQuery({user, mediaId, mediaType, source}) {
    const normalizedType = normalizeMediaType(mediaType)
    const normalizedSource = normalizeSource(source)
    const normalizedExternalId = normalizeExternalId(mediaId)
    const numericMediaId = Number(mediaId)
    const entityRef = entityRefFromPayload({
        source: normalizedSource,
        mediaType: normalizedType,
        externalId: normalizedExternalId,
    })
    const legacyAnimeConditions = normalizedType === defaultMediaType && normalizedSource === defaultSource
        ? [
            {mediaId: numericMediaId, mediaType: normalizedType, source: normalizedSource},
            {animeId: numericMediaId, mediaType: {$exists: false}},
            {animeId: numericMediaId, mediaType: normalizedType},
        ]
        : []
    const legacyModernConditions = Number.isFinite(numericMediaId)
        ? [{
            mediaId: numericMediaId,
            mediaType: normalizedType,
            source: normalizedSource,
        }]
        : []

    if (entityRef?.key) {
        return {
            user,
            $or: [
                {'entityRef.key': entityRef.key},
                {
                    externalId: entityRef.externalId,
                    mediaType: entityRef.domain,
                    source: entityRef.provider,
                },
                ...legacyAnimeConditions,
                ...legacyModernConditions,
            ],
        }
    }

    if (normalizedType === defaultMediaType && normalizedSource === defaultSource) {
        return {
            user,
            $or: [
                {mediaId: numericMediaId, mediaType: normalizedType, source: normalizedSource},
                {animeId: numericMediaId, mediaType: {$exists: false}},
                {animeId: numericMediaId, mediaType: normalizedType},
            ]
        }
    }

    return {
        user,
        mediaId: numericMediaId,
        mediaType: normalizedType,
        source: normalizedSource,
    }
}


// Get media list items by user id.
router.get('/:id', authenticateToken, async (req, res) => {
    if(req?.params?.id == 'undefined') return res.sendStatus(400)
    const mediaType = req?.query?.mediaType
    const source = req?.query?.source
    if (!mediaType && !source) {
        res.send(await publicLibraryResult(req, await MediaListItemModel
            .find({user: req.params.id, ...libraryVisibility(req, req.params.id)})
            .populate('user', 'userName img role')))
        return
    }

    const query = {
        user: req?.params?.id,
        ...libraryVisibility(req, req.params.id),
        mediaType: normalizeMediaType(mediaType),
        source: normalizeSource(source),
    }

    if (query.mediaType === defaultMediaType && query.source === defaultSource) {
        res.send(await publicLibraryResult(req, await MediaListItemModel
            .find({
                user: req?.params?.id,
                ...libraryVisibility(req, req.params.id),
                $or: [
                    {mediaType: query.mediaType, source: query.source},
                    {mediaType: {$exists: false}},
                ]
            })
            .populate('user', 'userName img role')))
    } else {
        res.send(await publicLibraryResult(req, await MediaListItemModel
            .find(query)
            .populate('user', 'userName img role')))
    }
})

// Get media list item by user id, media type, and media id.
router.get('/:userId/:mediaType/:mediaId/', authenticateToken, async (req, res) => {
    if(req?.params?.userId == 'undefined') {
        res.sendStatus(400)
    } else {
        res.send(await publicLibraryResult(req, await MediaListItemModel
            .findOne({...mediaFindQuery({
                user: req?.params?.userId,
                mediaId: req?.params?.mediaId,
                mediaType: req?.params?.mediaType,
                source: req?.query?.source,
            }), ...libraryVisibility(req, req.params.userId)})))
    }
})

router.get('/:userId/:animeId/', authenticateToken, async (req, res) => {
    if(req?.params?.userId == 'undefined') {
        res.sendStatus(400)
    } else {
        res.send(await publicLibraryResult(req, await MediaListItemModel
            .findOne({...mediaFindQuery({
                user: req?.params?.userId,
                mediaId: req?.params?.animeId,
                mediaType: defaultMediaType,
                source: defaultSource,
            }), ...libraryVisibility(req, req.params.userId)})))
    }
})

// Add media list item.
router.post('/', authenticateToken, async (req, res) => {
    if(req?.body?.user == 'undefined') {
        res.sendStatus(400)
    } else {
        const mediaId = mediaIdFromBody(req?.body)
        const mediaType = normalizeMediaType(req?.body?.mediaType)
        const source = normalizeSource(req?.body?.source)
        const entityRef = entityRefFromPayload(req.body, {
            mediaType,
            source,
            externalId: mediaId,
        })
        if (mediaId == null) {
            return res.sendStatus(400)
        }
        const listItemExists = await MediaListItemModel
            .find(mediaFindQuery({
                user: req?.body?.user,
                mediaId,
                mediaType,
                source,
            }))
        if(listItemExists?.length < 1) {
            const numericId = Number(mediaId)
            const mediaListItem = await MediaListItemModel.create({
                user: req?.body?.user,
                ...(Number.isSafeInteger(numericId) && {mediaId:numericId}),
                mediaType,
                source,
                externalId: entityRef?.externalId ?? normalizeExternalId(mediaId),
                entityRef,
                sourceId: req?.body?.sourceId ?? `${mediaId}`,
                animeId: req?.body?.animeId ?? (mediaType === defaultMediaType ? mediaId : undefined),
                title: req?.body?.title,
                status: req?.body?.status,
                progress: req?.body?.progress,
                progressTotal: progressTotalFromBody(req?.body),
                progressUnit: req?.body?.progressUnit,
                totalEpisodes: req?.body?.totalEpisodes ?? progressTotalFromBody(req?.body),
                rating: req?.body?.rating,
                image: req?.body?.image,
                format: req?.body?.format,
                genres: req?.body?.genres
            })
            if(mediaListItem) {
                res.status(201).send(await mediaListItem.populate('user', 'userName img role'))
            } else {
                res.sendStatus(400)
            }
        } else {
            res.sendStatus(400)
        }
    }
})

// Update media list item.
router.put('/:userId/:mediaType/:mediaId', authenticateToken, async (req, res) => {
    if(req?.params?.userId == 'undefined') {
        res.sendStatus(400)
    } else {
        try {
            const mediaItem = await MediaListItemModel
                .findOne(mediaFindQuery({
                    user: req?.params?.userId,
                    mediaId: req?.params?.mediaId,
                    mediaType: req?.params?.mediaType,
                    source: req?.query?.source,
                }))

            if (!mediaItem) {
                return res.sendStatus(404)
            }

            //optional updates
            mediaItem.progress = req?.body?.progress ?? mediaItem.progress
            mediaItem.rating = req?.body?.rating ?? mediaItem.rating
            mediaItem.status = req?.body?.status ?? mediaItem.status
            mediaItem.externalId = req?.body?.externalId ?? mediaItem.externalId
            mediaItem.entityRef = entityRefFromPayload(req.body, mediaItem) ?? mediaItem.entityRef

            //Very niche updates
            mediaItem.image = req?.body?.image ?? mediaItem.image
            mediaItem.totalEpisodes = req?.body?.totalEpisodes ?? mediaItem.totalEpisodes
            mediaItem.progressTotal = req?.body?.progressTotal ?? mediaItem.progressTotal
            mediaItem.progressUnit = req?.body?.progressUnit ?? mediaItem.progressUnit
            mediaItem.format = req?.body?.format ?? mediaItem.format
            mediaItem.genres = req?.body?.genres ?? mediaItem.genres

            const result = await mediaItem.save()
            if(result) {
                res.sendStatus(200)
            } else {
                res.sendStatus(400)
            }
        } catch(err) {
            console.log(err.message)
        }
    }

})

router.put('/:userId/:animeId', authenticateToken, async (req, res) => {
    if(req?.params?.userId == 'undefined') {
        res.sendStatus(400)
    } else {
        try {
            const mediaItem = await MediaListItemModel
                .findOne(mediaFindQuery({
                    user: req?.params?.userId,
                    mediaId: req?.params?.animeId,
                    mediaType: defaultMediaType,
                    source: defaultSource,
                }))

            if (!mediaItem) {
                return res.sendStatus(404)
            }

            mediaItem.progress = req?.body?.progress ?? mediaItem.progress
            mediaItem.rating = req?.body?.rating ?? mediaItem.rating
            mediaItem.status = req?.body?.status ?? mediaItem.status
            mediaItem.image = req?.body?.image ?? mediaItem.image
            mediaItem.totalEpisodes = req?.body?.totalEpisodes ?? mediaItem.totalEpisodes
            mediaItem.progressTotal = req?.body?.progressTotal ?? mediaItem.progressTotal
            mediaItem.progressUnit = req?.body?.progressUnit ?? mediaItem.progressUnit
            mediaItem.format = req?.body?.format ?? mediaItem.format
            mediaItem.genres = req?.body?.genres ?? mediaItem.genres

            const result = await mediaItem.save()
            if(result) {
                res.sendStatus(200)
            } else {
                res.sendStatus(400)
            }
        } catch(err) {
            console.log(err.message)
        }
    }
})

// Delete media list item.
router.delete('/:id', authenticateToken, async (req, res) => {
    if(req?.params?.userId == 'undefined') {
        res.sendStatus(400)
    } else {
        if(await MediaListItemModel.deleteOne({_id: req.params.id, user: req.user.user._id})) {
            res.sendStatus(204)
        } else {
            res.sendStatus(400)
        }
    }
})



module.exports = router
