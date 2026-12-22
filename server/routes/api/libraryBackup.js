const express = require('express')
const cookies = require('cookie-parser')
const authenticate = require('../../security/authenticateToken')
const {refreshAccount} = require('../../security/authenticateUser')
const {readWebsiteRefreshToken} = require('../../utils/authCookies')
const {shape,invalid,ApiError} = require('../../utils/companionInput')
const {maxBytes} = require('../../utils/libraryBackup')
const {backup,preview,restore,copyPrivate} = require('../../services/libraryBackup')

const router = express.Router()
router.use((req,res,next)=>{
    res.set('Cache-Control','private, no-store')
    res.set('X-Content-Type-Options','nosniff')
    res.set('Referrer-Policy','no-referrer')
    next()
})
async function download(res,owner) {
    const document = await backup(String(owner))
    res.attachment('omnilist-' + document.exportedAt.slice(0,10) + '.json').type('application/json').send(JSON.stringify(document))
}
// The short-lived owner check is not authentication. Only the HttpOnly
// Website session can authorize a file. Never put either value in a URL.
router.get('/download',cookies(),async (req,res)=>{
    if (req.get('Authorization') || req.get('Sec-Fetch-Site') !== 'same-origin') {
        throw new ApiError(403,'forbidden','Download a backup from Settings on this Website.')
    }
    const expected = req.cookies?.omnilist_backup_owner
    res.clearCookie('omnilist_backup_owner',{path:'/api/library-backup/download',sameSite:'strict'})
    const user = await refreshAccount(readWebsiteRefreshToken(req))
    if (!user) throw new ApiError(401,'unauthorized','Sign in again to download your library.')
    if (expected !== String(user._id)) throw new ApiError(409,'account_changed','Account changed. Reload Settings.')
    await download(res,user._id)
})
router.use(authenticate)
router.get('/',async (req,res)=>download(res,req.user.user._id))
router.use(express.json({limit:maxBytes+2048,inflate:false}))
router.post('/preview',async (req,res)=>{
    const {backup:file} = shape(req.body,['backup'],'preview')
    res.json(await preview(req.user.user._id,file))
})
router.post('/restore',async (req,res)=>{
    const {backup:file,ownerId,checksum,confirmed} = shape(req.body,['backup','ownerId','checksum','confirmed'],'restore')
    if (confirmed !== true || checksum !== file?.checksum || ownerId !== req.user.user._id) invalid('owner or confirmation')
    res.json(await restore(ownerId,file))
})
router.post('/copy-private',async (req,res)=>{
    const fields=['backup','ownerId','checksum','confirmed','keys']
    const {backup:file,ownerId,checksum,confirmed,keys}=shape(req.body,fields,'private transfer')
    if(confirmed!==true||checksum!==file?.checksum||ownerId!==req.user.user._id)invalid('owner or confirmation')
    res.json(await copyPrivate(ownerId,file,keys))
})
router.use((error,req,res,next)=>{
    if (error instanceof ApiError) return res.status(error.status).json({code:error.code,message:error.message})
    if (error.status === 413) return res.status(413).json({code:'too_large',message:'Choose a backup smaller than 20 MB.'})
    if (error.status === 400 || error.status === 415) return res.status(error.status).json({code:'invalid_backup',message:'Invalid backup document.'})
    // Never echo documents, queries or Mongoose validation values.
    res.status(500).json({code:'backup_failed',message:'Unable to complete the library backup operation.'})
})
module.exports = router
