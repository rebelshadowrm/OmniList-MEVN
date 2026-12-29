const {publicUserResult} = require('../../utils/gameVisibility')
const express = require('express')
const dotenv = require("dotenv")
dotenv.config()
const UserModel = require('../../models/user/user')
const authenticateToken = require('../../security/authenticateToken')
const {normalizeFavoriteMedia, sameFavoriteMedia} = require('../../utils/catalogEntities')
const {numericProfileTheme, authorFields, moderationFields, moderationAccount, ownerAccount, publicProfile} = require('../../utils/accountResponses')

const router = express.Router()

function normalizeUsername(username) {
    return username?.trim()?.toLowerCase()
}

function isEmailLike(value) {
    return /^\S+@\S+\.\S+$/.test(value)
}

function usernameCooldownMs(changeCount) {
    if (changeCount <= 0) return 0
    if (changeCount === 1) return 24 * 60 * 60 * 1000
    return 30 * 24 * 60 * 60 * 1000
}

function daysRemaining(ms) {
    return Math.ceil(ms / (24 * 60 * 60 * 1000))
}

const validId = value => typeof value === 'string' && /^[a-f0-9]{24}$/i.test(value)
const isModerator = role => role === 'ADMIN' || role === 'MOD'
const publicFields = authorFields + ' bgImg userProfile userPreferences profilePrivate'

router.use((req, res, next) => { res.set('Cache-Control', 'private, no-store'); next() })

router.get('/', authenticateToken, async (req, res) => {
    const id = req.user?.user?._id
    const actor = validId(id) && await UserModel.findById(id).select('role status').lean()
    if (!isModerator(actor?.role) || actor.status === 'SUSPENDED') return res.sendStatus(403)
    const admin = actor.role === 'ADMIN'
    const accounts = await UserModel.find().select(moderationFields + (admin ? ' email' : '')).lean()
    res.send(accounts.map(account => moderationAccount(account, admin)))
})

router.get('/:id', authenticateToken, async (req, res) => {
    const {id} = req.params
    if (!validId(id)) return res.sendStatus(400)
    const owner = id === req.user?.user?._id
    const query = UserModel.findById(id)
    const user = await (owner ? query : query.select(publicFields))
    if (!user) return res.sendStatus(400)
    if (!owner && user.profilePrivate) return res.sendStatus(404)
    res.send(owner ? ownerAccount(user) : await publicUserResult(req, publicProfile(user)))
})

router.get('/username/:username', authenticateToken, async (req, res) => {
    const user = await UserModel.findOne({userName: req.params.username}).select(publicFields)
    if (!user) return res.sendStatus(400)
    if (user.profilePrivate && String(user._id)!==req.user?.user?._id) return res.sendStatus(404)
    res.send(await publicUserResult(req, publicProfile(user)))
})

// Update User
router.put('/:id', authenticateToken, async (req, res) => {
    const target = req.params.id
    if (validId(target)) {
        const id = req.user?.user?._id
        if (!validId(id)) return res.sendStatus(403)
        const actor = await UserModel.findById(id).select('role status').lean()
        if (!actor || actor.status === 'SUSPENDED') return res.sendStatus(403)
        const owner = id === target
        const role = actor.role
        const canModerate = (isModerator(role) && req.body?.status !== undefined)
            || (role === 'ADMIN' && req.body?.role !== undefined)
        if (!owner && !canModerate) return res.sendStatus(403)
        const user = await UserModel.findById(target)
        if(user) {
            let profileTheme
            let dashboardHome
            if(owner) {
                if(req?.body?.userName) {
                    const nextUserName = normalizeUsername(req?.body?.userName)
                    if (!nextUserName || nextUserName.length < 3 || nextUserName.length > 30) {
                        return res.status(400).send('Username must be between 3 and 30 characters')
                    }
                    if (!/^[a-z0-9._-]+$/.test(nextUserName) || isEmailLike(nextUserName)) {
                        return res.status(400).send('Username can only use letters, numbers, periods, underscores, and hyphens')
                    }

                    if (nextUserName !== user.userName) {
                        const changeCount = user.userNameChangeCount ?? 0
                        const cooldownMs = usernameCooldownMs(changeCount)
                        const changedAt = user.userNameChangedAt?.getTime?.() ?? 0
                        const availableAt = changedAt + cooldownMs
                        if (Date.now() < availableAt) {
                            return res.status(429).send(`Username can be changed again in ${daysRemaining(availableAt - Date.now())} day(s)`)
                        }

                        const userName = await UserModel.findOne({
                            userName: nextUserName,
                            _id: {$ne: user._id}
                        })
                        if(userName) {
                            return res.status(409).send('Username exists')
                        }

                        user.userNameChangeCount = changeCount + 1
                        user.userNameChangedAt = Date.now()
                    }

                    user.userName = nextUserName
                }
                if (req.body?.showAdultGames !== undefined) {
                    if (typeof req.body.showAdultGames !== 'boolean') return res.sendStatus(400)
                    user.showAdultGames = req.body.showAdultGames
                }
                if (req.body?.profilePrivate!==undefined) {
                    if (typeof req.body.profilePrivate!=='boolean') return res.sendStatus(400)
                    user.profilePrivate=req.body.profilePrivate
                }
                user.firstName = req?.body?.firstName ?? user.firstName
                user.lastName = req?.body?.lastName ?? user.lastName
                user.img = req?.body?.img ?? user.img
                user.imgAlt = req?.body?.imgAlt ?? user.imgAlt
                user.bgImg = req?.body?.bgImg ?? user.bgImg
                if (Object.prototype.hasOwnProperty.call(req.body, 'dateOfBirth')) {
                    user.dateOfBirth = req.body.dateOfBirth ? new Date(req.body.dateOfBirth) : undefined
                }
                const submittedTheme = req.body?.userPreferences?.themes?.profileTheme
                if (submittedTheme !== undefined) {
                    profileTheme = numericProfileTheme(submittedTheme)
                    if (!profileTheme) return res.status(400).json({message: 'Invalid theme hue or chroma. Reopen Settings and try again.'})
                    user.set('userPreferences.themes.profileTheme', profileTheme)
                    user.markModified('userPreferences')
                }
                dashboardHome = req?.body?.userPreferences?.dashboardLayout?.home
                if (dashboardHome !== undefined) {
                    user.set('userPreferences.dashboardLayout.home', dashboardHome)
                    user.markModified('userPreferences')
                }
                user.userProfile.bio = req?.body?.bio ?? user.userProfile.bio
                if(req?.body?.addFavorite) {
                    let favorite = req.body.addFavorite
                    const game = await require('../../services/gameCatalog').resolveGamePayload(favorite)
                    if (game) {
                        const detail = await require('../../services/gameCatalog').gameDetail(game._id, {refresh: false})
                        favorite = {id: detail.id, catalogEntityId: detail.id, mediaType: 'GAME', source: 'OMNILIST', entityRef: detail.entityRef, title: detail.title, coverImage: {large: ''}}
                    }
                    const add = normalizeFavoriteMedia(favorite)
                    user.userProfile.favorites.mediaFavorites = user.userProfile.favorites.mediaFavorites ?? []
                    user.userProfile.favorites.animeFavorites = user.userProfile.favorites.animeFavorites ?? []
                    const mediaFavorites = user?.userProfile?.favorites?.mediaFavorites ?? []
                    const legacyFavorites = user?.userProfile?.favorites?.animeFavorites ?? []
                    const filter = [
                        ...mediaFavorites.map(({media}) => media),
                        ...legacyFavorites.map(({anime}) => anime),
                    ].filter(media => sameFavoriteMedia(media, add))
                    if(filter.length === 0) {
                        user.userProfile.favorites.mediaFavorites.push({
                            media: add
                        })
                        user.markModified('userProfile')
                    }
                }
                if (req?.body?.removeFavorite) {
                    const remove = normalizeFavoriteMedia(req?.body?.removeFavorite)
                    user.userProfile.favorites.mediaFavorites = user.userProfile.favorites.mediaFavorites ?? []
                    user.userProfile.favorites.animeFavorites = user.userProfile.favorites.animeFavorites ?? []
                    user.userProfile.favorites.mediaFavorites
                        =
                        user.userProfile.favorites.mediaFavorites
                        .filter(({media}) => !sameFavoriteMedia(media, remove))
                    user.userProfile.favorites.animeFavorites
                        =
                        user.userProfile.favorites.animeFavorites
                        .filter(({anime}) => !sameFavoriteMedia(anime, remove))
                    user.markModified('userProfile')
                }
                if (req?.body?.socialName) {
                    user.userProfile.socials.push({
                        socialName: req?.body?.socialName,
                        socialType: req?.body?.socialType,
                        socialValue: req?.body?.socialValue
                    })
                }
                if (req?.body?.removeSocial) {
                    const id = req?.body?.removeSocial
                    user.userProfile.socials =
                        user.userProfile.socials
                        .filter( ({_id}) => _id.toString() !== id )
                }
            }

            // Admin / Mod changes
            if(role === 'ADMIN') {
                user.role = req?.body?.role ?? user.role
            }
            if(isModerator(role)) {
                user.status = req?.body?.status ?? user.status
            }

            await user.save()

            if (profileTheme !== undefined) {
                await UserModel.updateOne(
                    {_id: user._id},
                    {$set: {'userPreferences.themes.profileTheme': profileTheme}}
                )
            }
            if (dashboardHome !== undefined) {
                await UserModel.updateOne(
                    {_id: user._id},
                    {$set: {'userPreferences.dashboardLayout.home': dashboardHome}}
                )
            }

            const updatedUser = await UserModel.findById(user._id)
            return res.status(200).send(owner ? ownerAccount(updatedUser ?? user) : moderationAccount(updatedUser ?? user, role === 'ADMIN'))
        } else {
            return res.sendStatus(400)
        }
    }
    return res.sendStatus(400)
})

module.exports = router
