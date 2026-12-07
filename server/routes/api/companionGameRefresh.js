const express = require('express')
const authenticateToken = require('../../security/authenticateToken')
const companionAccount = require('../../security/companionAccount')
const {ApiError,array,id,invalid,key,shape} = require('../../utils/companionInput')
const {GameError} = require('../../utils/gameInput')
const {requireGameRefresh} = require('../../services/savedWorkCapabilities')
const refresh = require('../../services/companionGameRefresh')

const router = express.Router()
router.use((req,res,next) => {
    res.set('Cache-Control','private, no-store')
    res.set('Referrer-Policy','no-referrer')
    next()
},authenticateToken.withCompanion,companionAccount,(req,res,next) => {
    if (req.companionSession?.clientId !== 'omnilist-desktop') {
        throw new ApiError(403,'insufficient_scope','An active OmniList Desktop session is required.')
    }
    requireGameRefresh()
    next()
},express.json({limit:'8kb',inflate:false}))

router.post('/',async (req,res) => {
    if (!req.is('application/json')) throw new ApiError(415,'unsupported_format','Send a JSON game refresh batch.')
    const body = shape(req.body,['gameIds'],'game refresh batch')
    const gameIds = array(body.gameIds,refresh.limits.maxGames,value => id(value,'game ID'),'game IDs')
    if (!gameIds.length || new Set(gameIds).size !== gameIds.length) invalid('distinct game IDs')
    const {sessionVersion} = req.user
    const result = await refresh.submit(String(req.account._id),{id:req.companionSession._id,sessionVersion},
        key(req.get('Idempotency-Key')),gameIds)
    res.location(req.baseUrl + '/' + result.batchId).status(202).json(result)
})

router.get('/:batchId',async (req,res) => {
    res.json(await refresh.status(String(req.account._id),id(req.params.batchId,'batch ID')))
})

router.use((req,res) => res.status(404).json({code:'not_found',message:'Game refresh endpoint not found.'}))
router.use((error,req,res,next) => {
    if (error.retryAfter) res.set('Retry-After',String(error.retryAfter))
    if (error instanceof ApiError || error instanceof GameError) {
        return res.status(error.status).json({code:error.code,message:error.message,
            ...(error.retryAfter && {retryAt:new Date(Date.now() + error.retryAfter * 1000)})})
    }
    if (error.type === 'entity.too.large') return res.status(413).json({code:'body_too_large',message:'Batch exceeds 8 KiB.'})
    if (error.type === 'entity.parse.failed') return res.status(400).json({code:'invalid_request',message:'Invalid JSON body.'})
    if (error.type === 'encoding.unsupported') return res.status(415).json({code:'unsupported_format',message:'Send uncompressed JSON.'})
    console.error('Companion game refresh failed:',error.name,error.code ?? '')
    res.status(500).json({code:'internal_error',message:'Unable to process game refresh.'})
})

module.exports = router
