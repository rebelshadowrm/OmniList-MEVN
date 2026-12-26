const express = require('express')
const dotenv = require("dotenv")
dotenv.config()
const ReviewModel = require('../../models/review')
const authenticateToken = require("../../security/authenticateToken");
const {entityRefFromPayload, normalizeDomain, normalizeExternalId, normalizeProvider} = require('../../utils/entityRef')
const {defaultSourceForMediaType} = require('../../utils/catalogEntities')
const router = express.Router()

function normalizeMediaType(mediaType) {
    return normalizeDomain(mediaType ?? 'ANIME')
}

function normalizeSource(source) {
    return normalizeProvider(source ?? 'ANILIST')
}

function mediaThreadQuery(mediaType, subjectId) {
    const normalizedType = normalizeMediaType(mediaType)
    const normalizedExternalId = normalizeExternalId(subjectId)
    const nativeId = /^[a-f0-9]{24}$/i.test(normalizedExternalId)
    const numericSubjectId = nativeId ? NaN : Number(subjectId)
    const entityRef = entityRefFromPayload({
        mediaType: normalizedType,
        source: nativeId ? 'OMNILIST' : defaultSourceForMediaType(normalizedType),
        externalId: normalizedExternalId,
    })
    const legacyConditions = Number.isFinite(numericSubjectId)
        ? [
            {
                subjectId: numericSubjectId,
                mediaType: normalizedType,
            },
            ...(normalizedType === 'ANIME'
                ? [{
                    subjectId: numericSubjectId,
                    mediaType: {$exists: false},
                }]
                : []),
        ]
        : []

    if (entityRef?.key) {
        return {
            $or: [
                {'entityRef.key': entityRef.key},
                {
                    sourceId: entityRef.externalId,
                    mediaType: entityRef.domain,
                    source: entityRef.provider,
                },
                ...legacyConditions,
            ],
        }
    }

    if (normalizedType === 'ANIME') {
        return {
            subjectId: numericSubjectId,
            $or: [
                {mediaType: normalizedType},
                {mediaType: {$exists: false}},
            ],
        }
    }

    return {
        subjectId: numericSubjectId,
        mediaType: normalizedType,
    }
}


// Get Reviews
router.get('/', authenticateToken, async (req, res) => {
    res.send(await ReviewModel.find()
        .populate('user', 'userName img imgAlt role')
        .populate('comments.comment.user', 'userName img imgAlt role'))
})

// Legacy anime route; prefer /media/:mediaType/:id.
router.get('/anime/:id', async (req, res) => {
    res.send(await ReviewModel
        .find(mediaThreadQuery('ANIME', req?.params?.id))
        .populate('user', 'userName img imgAlt role')
        .populate('comments.comment.user', 'userName img imgAlt role'))
})

// Get reviews by media type
router.get('/media/:mediaType/:id', async (req, res) => {
    if (['GAME', 'VN', 'AVN'].includes(req.params.mediaType.toUpperCase())) {
        try {
            const game = await require('../../services/gameCatalog').resolveGamePayload({mediaType: req.params.mediaType, source: req.query.source ?? defaultSourceForMediaType(req.params.mediaType), sourceId: req.params.id})
            req.params.mediaType = 'GAME'
            req.params.id = String(game._id)
        } catch (error) { return res.status(error.status ?? 500).json({message: error.status ? error.message : 'Unable to resolve game'}) }
    }

    res.send(await ReviewModel
        .find(mediaThreadQuery(req?.params?.mediaType, req?.params?.id))
        .populate('user', 'userName img imgAlt role')
        .populate('comments.comment.user', 'userName img imgAlt role'))
})

// Get reviews by user
router.get('/user/:id', authenticateToken, async (req, res) => {
    res.send(await ReviewModel
        .where('user')
        .equals(req?.params?.id)
        .populate('user', 'userName img imgAlt role')
        .populate('comments.comment.user', 'userName img imgAlt role'))
})

router.get('/:id', async (req, res) => {
    res.send(await ReviewModel.findById(req.params.id)
        .populate('user', 'userName img imgAlt role')
        .populate('comments.comment.user', 'userName img imgAlt role'))
})

// Add review
router.post('/', authenticateToken, require('../../security/gameSocialIdentity'), async (req, res) => {
    const entityRef = entityRefFromPayload(req.body, {
        source: req.body.source ?? req.body.entityRef?.provider ?? defaultSourceForMediaType(req.body.mediaType),
        mediaType: req.body.mediaType ?? req.body.entityRef?.domain,
        externalId: req.body.subjectId ?? req.body.sourceId,
    })
    const mediaType = normalizeMediaType(req.body.mediaType ?? entityRef?.domain)
    const source = normalizeSource(req.body.source ?? entityRef?.provider ?? defaultSourceForMediaType(mediaType))
    const subjectId = Number(req.body.subjectId ?? entityRef?.externalId)
    let review = await require('../../security/gameSocialIdentity').createPost(req,ReviewModel,{
        catalogEntityId: req.body.catalogEntityId,
        user: req.user.user._id,
        title: req.body.title,
        subject: req.body.subject,
        subjectId: Number.isFinite(subjectId) ? subjectId : undefined,
        mediaType,
        source,
        sourceId: req.body.sourceId ?? entityRef?.externalId ?? `${req.body.subjectId ?? ''}`,
        entityRef,
        body: req.body.body
    })
    if(review) {
        review = await review.populate('user', 'userName img imgAlt role')
        review = await review.populate('comments.comment.user', 'userName img imgAlt role')
        res.status(201).send(review)
    } else {
        res.sendStatus(400)
    }
})

require('../../security/threadWrites')(router, ReviewModel, 'reviewId')

module.exports = router
