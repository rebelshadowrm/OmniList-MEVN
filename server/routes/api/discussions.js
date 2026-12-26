const express = require('express')
const dotenv = require("dotenv")
dotenv.config()
const DiscussionModel = require('../../models/discussion')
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


// Get Discussions
router.get('/', authenticateToken, async (req, res) => {
    res.send(await DiscussionModel.find()
        .populate('user', 'userName img imgAlt role')
        .populate('comments.comment.user', 'userName img imgAlt role'))
})

// Legacy anime route; prefer /media/:mediaType/:id.
router.get('/anime/:id', async (req, res) => {
    res.send(await DiscussionModel
        .find(mediaThreadQuery('ANIME', req?.params?.id))
        .populate('user', 'userName img imgAlt role')
        .populate('comments.comment.user', 'userName img imgAlt role'))
})

// Get discussion by media type
router.get('/media/:mediaType/:id', async (req, res) => {
    if (['GAME', 'VN', 'AVN'].includes(req.params.mediaType.toUpperCase())) {
        try {
            const game = await require('../../services/gameCatalog').resolveGamePayload({mediaType: req.params.mediaType, source: req.query.source ?? defaultSourceForMediaType(req.params.mediaType), sourceId: req.params.id})
            req.params.mediaType = 'GAME'
            req.params.id = String(game._id)
        } catch (error) { return res.status(error.status ?? 500).json({message: error.status ? error.message : 'Unable to resolve game'}) }
    }

    res.send(await DiscussionModel
        .find(mediaThreadQuery(req?.params?.mediaType, req?.params?.id))
        .populate('user', 'userName img imgAlt role')
        .populate('comments.comment.user', 'userName img imgAlt role'))
})

// Get discussion by user
router.get('/user/:id', authenticateToken, async (req, res) => {
    res.send(await DiscussionModel
        .where('user')
        .equals(req?.params?.id)
        .populate('user', 'userName img imgAlt role')
        .populate('comments.comment.user', 'userName img imgAlt role'))
})

router.get('/:id', async (req, res) => {
    res.send(await DiscussionModel.findById(req.params.id)
        .populate('user', 'userName img imgAlt role')
        .populate('comments.comment.user', 'userName img imgAlt role'))
})

// Add Discussion
router.post('/', authenticateToken, require('../../security/gameSocialIdentity'), async (req, res) => {
    const entityRef = entityRefFromPayload(req.body, {
        source: req.body.source ?? req.body.entityRef?.provider ?? defaultSourceForMediaType(req.body.mediaType),
        mediaType: req.body.mediaType ?? req.body.entityRef?.domain,
        externalId: req.body.subjectId ?? req.body.sourceId,
    })
    const mediaType = normalizeMediaType(req.body.mediaType ?? entityRef?.domain)
    const source = normalizeSource(req.body.source ?? entityRef?.provider ?? defaultSourceForMediaType(mediaType))
    const subjectId = Number(req.body.subjectId ?? entityRef?.externalId)
    let discussion = await require('../../security/gameSocialIdentity').createPost(req,DiscussionModel,{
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
    if(discussion) {
        discussion = await discussion.populate('user', 'userName img imgAlt role')
        discussion = await discussion.populate('comments.comment.user', 'userName img imgAlt role')
        res.status(201).send(discussion)
    } else {
        res.sendStatus(400)
    }
})

require('../../security/threadWrites')(router, DiscussionModel, 'discussionId')

module.exports = router
