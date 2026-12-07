const express = require('express')
const authenticate = require('../../security/authenticateToken')
const {workTracking} = require('../../services/companion')
const {ReadingRecovery} = require('../../models/companion')
const {id, revision, shape, tracking} = require('../../utils/companionInput')

const router = express.Router()
router.use((req,res,next) => {
    res.set('Cache-Control','private, no-store')
    next()
},authenticate)

router.get('/:id', async (req,res) => {
    const owner = req.user.user._id
    const binding = await workTracking(owner,id(req.params.id))
    const source = binding && await ReadingRecovery.findOne({owner, trackingId:binding.trackingId,
        'capture.resumeChapter':binding.tracking.resumeChapter})
        .sort({'capture.progress.observedAt':-1, _id:-1}).select('capture.resumeUrl capture.resumeChapter').lean()
    res.json({binding, ...(source?.capture?.resumeUrl && {resume:{
        url:source.capture.resumeUrl, chapter:source.capture.resumeChapter ?? null,
    }})})
})

router.put('/:id', express.json({limit:'16kb'}), async (req,res) => {
    const body = shape(req.body,['baseRevision','patch'],'work tracking edit')
    const patch = tracking(shape(body.patch,['status','rating','progress','completedChapter','resumeChapter'],'work tracking patch'))
    res.json({binding:await workTracking(req.user.user._id, id(req.params.id), {baseRevision:revision(body.baseRevision), patch})})
})

router.use((error, req, res, next) => {
    if (!error.status) return next(error)
    res.status(error.status).json({code:error.code, message:error.message})
})

module.exports = router
