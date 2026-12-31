const express = require('express')
const dotenv = require("dotenv")
dotenv.config()
const MediaListItemModel = require('../../models/mediaListItem')
const authenticateToken = require("../../security/authenticateToken");
const {entityRefFromPayload, entityRefQuery, normalizeDomain, normalizeExternalId, normalizeProvider} = require('../../utils/entityRef')

const {publicLibraryResult} = require('../../utils/gameVisibility')
const {listProgress,publicListProgress} = require('../../utils/readingPosition')

// Project only the numeric position. Companion metadata includes private
// reader addresses, local versions and notes even on a public list.
function listRow(item,owner = true) {
    if (!item) return null
    const row = item.toObject()
    row.progress = owner ? listProgress(row) : publicListProgress(row)
    for (const key of ['companion','companionPrivate','mediaIdentityId','notes','personalTags',
        'playedVersion','installedVersion','savedVersion','privateExactResume']) delete row[key]
    return row
}
async function readList(req,query) {
    const result = await query.select('+companion')
    const owner = String(req.user.user._id) === String(req.params.id ?? req.params.userId)
    const project = item => listRow(item,owner)
    return publicLibraryResult(req,Array.isArray(result) ? result.map(project) : project(result))
}
const {websiteRef, saveWebsiteWork} = require('../../services/savedWork')
const router = express.Router()
const User = require('../../models/user/user')

async function checkProfile(req,res,next) {
    const owner = req.params.id ?? req.params.userId
    if (!/^[0-9a-f]{24}$/i.test(owner)) return res.sendStatus(400)
    if (req.user.user._id !== owner && await User.exists({_id:owner,profilePrivate:true})) return res.sendStatus(404)
    next()
}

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
router.get('/:id', authenticateToken, checkProfile, async (req, res) => {
    if(req?.params?.id == 'undefined') return res.sendStatus(400)
    const mediaType = req?.query?.mediaType
    const source = req?.query?.source
    if (!mediaType && !source) {
        res.send(await readList(req, MediaListItemModel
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

    // Only the viewer's own card controls need this index. Avoid fetching
    // profile images, companion records and full titles on every browse.
    if (req.query.cards === 'true' && req.user.user._id === req.params.id &&
        query.mediaType === 'GAME' && query.source === 'OMNILIST') {
        return res.json(await MediaListItemModel.find(query)
            .select('_id externalId catalogEntityId status progress').lean())
    }

    if (req.query.cards === 'true' && req.user.user._id === req.params.id &&
        ['ANIME','MANGA','BOOK','MOVIE','TV'].includes(query.mediaType)) {
        // Other providers can already be bound to a saved OmniList page.
        // Keep their provider identity distinct and expose only the owner badge.
        const types = query.mediaType === 'MANGA' ? ['MANGA','MANHWA','MANHUA','WEBCOMIC'] :
            query.mediaType === 'ANIME' ? ['ANIME',null] : [query.mediaType]
        const rows = await MediaListItemModel.find({user:query.user,mediaType:{$in:types}})
            .select('mediaType source externalId mediaId sourceId animeId entityRef.key catalogEntityId +mediaIdentityId '+
                'status progress progressUnit companion.progressOrigin companion.completedChapter companion.resumeChapter').lean()
        return res.json(rows.map(row=>({
            _id:row._id,mediaType:row.mediaType ?? 'ANIME',source:row.source,
            entityRef:row.entityRef,externalId:row.externalId ?? row.sourceId ?? row.mediaId ?? row.animeId,
            catalogEntityId:row.catalogEntityId ?? row.mediaIdentityId,status:row.status,progress:listProgress(row),
        })))
    }

    if (query.mediaType === defaultMediaType && query.source === defaultSource) {
        res.send(await readList(req, MediaListItemModel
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
        res.send(await readList(req, MediaListItemModel
            .find(query)
            .populate('user', 'userName img role')))
    }
})

// Get media list item by user id, media type, and media id.
router.get('/:userId/:mediaType/:mediaId/', authenticateToken, checkProfile, async (req, res) => {
    if(req?.params?.userId == 'undefined') {
        res.sendStatus(400)
    } else {
        res.send(await readList(req, MediaListItemModel
            .findOne({...mediaFindQuery({
                user: req?.params?.userId,
                mediaId: req?.params?.mediaId,
                mediaType: req?.params?.mediaType,
                source: req?.query?.source,
            }), ...libraryVisibility(req, req.params.userId)})))
    }
})

router.get('/:userId/:animeId/', authenticateToken, checkProfile, async (req, res) => {
    if(req?.params?.userId == 'undefined') {
        res.sendStatus(400)
    } else {
        res.send(await readList(req, MediaListItemModel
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
    const {body} = req
    const owner = req.user.user._id
    const mediaType = normalizeMediaType(body.mediaType)
    const source = normalizeSource(body.source)
    const entityRef = websiteRef(mediaType, source, mediaIdFromBody(body))
    const mediaId = entityRef.externalId
    const numericId = Number(mediaId)
    const row = {
        ...(Number.isSafeInteger(numericId) && {mediaId:numericId}),
        mediaType, source, externalId:mediaId, entityRef, sourceId:mediaId,
        ...(mediaType === defaultMediaType && {animeId:numericId}),
        title:body.title, status:body.status, progress:body.progress,
        progressTotal:progressTotalFromBody(body), progressUnit:body.progressUnit,
        totalEpisodes:body.totalEpisodes ?? progressTotalFromBody(body),
        rating:body.rating, image:body.image, format:body.format, genres:body.genres,
    }
    const result = await saveWebsiteWork({owner, row, ref:entityRef, evidence:body.catalogEvidence,
        filter:mediaFindQuery({user:owner, mediaId, mediaType, source})})
    const item = await result.item.populate('user', 'userName img role')
    res.status(result.created ? 201 : 200).send({...listRow(item), binding:result.binding})
})

router.use((error, req, res, next) => {
    if (!error.status) return next(error)
    res.status(error.status).json({code:error.code, message:error.message})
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
            if (err.name==='ValidationError' || err.name==='CastError') return res.status(400).json({message:'Invalid list entry'})
            throw err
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
            if (err.name==='ValidationError' || err.name==='CastError') return res.status(400).json({message:'Invalid list entry'})
            throw err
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
