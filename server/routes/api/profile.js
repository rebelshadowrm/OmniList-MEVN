const express = require('express')
const User = require('../../models/user/user')
const places = require('../../services/readingPlaces')
const Item = require('../../models/mediaListItem')
const Source = require('../../models/entitySource')
const Entity = require('../../models/catalogEntity')
const authenticate = require('../../security/authenticateToken')
const {visibleGameRecords} = require('../../utils/gameVisibility')

const router = express.Router()
const imageHosts = new Set(['s4.anilist.co', 's3.anilist.co', 'image.tmdb.org', 'covers.openlibrary.org'])
const publicFields = 'title mediaType source externalId mediaId sourceId animeId entityRef catalogEntityId status rating progress progressTotal totalEpisodes progressUnit image genres companionPrivate'

function publicImage(value, catalogOnly = true) {
    try {
        const url = new URL(value)
        if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
            (!catalogOnly || (url.protocol === 'https:' && imageHosts.has(url.hostname) && !url.port))) {
            return url.origin + url.pathname + (catalogOnly ? '' : url.search)
        }
    } catch { /* Missing artwork uses the existing client fallback. */ }
}

function profileHeader(profile) {
    const colors = profile.userPreferences?.themes?.profileTheme
    const profileTheme = Object.fromEntries(['primaryColor','secondaryColor','accentColor'].flatMap(key =>
        typeof colors?.[key] === 'string' && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(colors[key].trim())
            ? [[key, colors[key].trim()]] : []))
    if (['basic','advanced'].includes(colors?.mode)) profileTheme.mode = colors.mode
    if (['original','true','split','triadic'].includes(colors?.paletteMode)) profileTheme.paletteMode = colors.paletteMode
    const numeric = require('../../utils/accountResponses').numericProfileTheme(colors)
    if (numeric) Object.assign(profileTheme, numeric)
    return {_id:profile._id, userName:profile.userName,
        img:publicImage(profile.img, false), bgImg:publicImage(profile.bgImg, false), imgAlt:facets([profile.imgAlt])[0],
        userPreferences:{themes:{profileTheme}}}
}

function facets(values) {
    return values.map(value => typeof value === 'string' ? value : value?.name)
        .filter(value => typeof value === 'string' && value.length <= 80 && /[\p{L}\p{N}]/u.test(value) &&
            !/[\\/]|(?:https?|file):|www\.|[\p{Cc}\p{Cf}]/iu.test(value)).map(value => value.trim())
}

router.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store')
    if (req.get('Authorization')) return authenticate(req, res, next)
    next()
})

router.get('/:username', async (req, res) => {
    if (req.params.username.length > 128) return res.sendStatus(404)
    const profile = await User.findOne({userName:req.params.username})
        .select('userName status img imgAlt bgImg userPreferences.themes.profileTheme').lean()
    if (!profile || (profile.status ?? 'OK') !== 'OK') return res.sendStatus(404)
    const signedIn = Boolean(req.user)
    const isOwner = req.user?.user?._id === String(profile._id)
    const rows = await Item.find({user:profile._id, ...(!isOwner && {companionPrivate:{$ne:true}})})
        .select(publicFields + (isOwner ? ' +companion +mediaIdentityId' : '')).lean()
    // Older companion imports can have a shared identity but no website catalogEntityId.
    // Only use a shared work of the right kind as a fallback for non-AniList titles.
    const fallbackIds = isOwner ? rows.filter(row => !row.catalogEntityId && row.mediaIdentityId &&
        ['ANIME','MANGA'].includes(row.mediaType) && (row.entityRef?.provider ?? row.source) !== 'ANILIST')
        .map(row => row.mediaIdentityId) : []
    const fallbackWorks = fallbackIds.length ? await Entity.find({_id:{$in:fallbackIds}, provisionalOwner:null,
        mergedInto:null, kind:{$in:['ANIME','MANGA']}}).select('kind').lean() : []
    const sharedKinds = new Map(fallbackWorks.map(work => [String(work._id), work.kind]))
    const games = rows.filter(row => ['GAME','VN','AVN'].includes(row.mediaType))
    const publicGames = await visibleGameRecords(games, isOwner || (signedIn && req.query.includeAdult === 'true'))
    const allowedGames = new Set(publicGames)
    const privateIds = isOwner ? games.filter(row => row.companionPrivate && !row.catalogEntityId && row.mediaIdentityId)
        .map(row => row.mediaIdentityId) : []
    const privateGames = privateIds.length ? await Entity.find({_id:{$in:privateIds},kind:'GAME',provisionalOwner:profile._id,
        mergedInto:null,workState:'details-under-review',localKey:/^desktop-install:[a-f0-9]{64}$/}).select('_id').lean() : []
    const installed = new Set(privateGames.map(work => String(work._id)))
    const gameIds = [...new Set(publicGames.map(row => row.catalogEntityId).filter(Boolean).map(String))]
    const [editions, sources] = gameIds.length ? await Promise.all([
        Entity.find({_id:{$in:gameIds}, provisionalOwner:null, mergedInto:null}).select('kind classifications workState title overrides.title').lean(),
        Source.find({entityId:{$in:gameIds}}).select('entityId metadata.genres metadata.tags metadata.title source lastSuccessAt').lean(),
    ]) : [[], []]
    const byId = new Map(editions.map(edition => [String(edition._id), edition]))
    const gameTags = new Map()
    const verified = new Map()
    for (const source of sources) {
        const id = String(source.entityId)
        if (source.lastSuccessAt && typeof source.metadata?.title === 'string' && source.metadata.title.trim()) {
            if (!verified.has(id)) verified.set(id,new Set())
            verified.get(id).add(source.source)
        }
        const tags = ['genres', 'tags'].flatMap(key => Array.isArray(source.metadata?.[key]) ? source.metadata[key] : [])
        gameTags.set(id, [...(gameTags.get(id) ?? []), ...facets(tags)])
    }
    const reading = isOwner ? await places.overview(profile._id,rows) : new Map()
    const gameRows = new Set(games)
    const entries = rows.flatMap(row => {
        const game = byId.get(String(row.catalogEntityId))
        const privateGame = isOwner && gameRows.has(row) && row.companionPrivate && installed.has(String(row.mediaIdentityId))
        if (gameRows.has(row) && !privateGame && (!allowedGames.has(row) || !game)) return []
        const mediaType = game || privateGame ? 'GAME' : row.entityRef?.domain ?? row.mediaType ?? 'ANIME'
        const id = String(game ? row.catalogEntityId : row.entityRef?.externalId ?? row.externalId ?? row.sourceId ?? row.mediaId ?? row.animeId ?? '')
        const externalId = /^[a-z\d_.-]{1,180}$/i.test(id) ? id : undefined
        const privateEntry = row.companionPrivate === true
        // Navigation and permission to edit a tracking record are independent.
        // An ID from MAL or Kitsu is not interchangeable with an AniList ID.
        const provider = row.entityRef?.provider ?? row.source
        const aniListType = ['ANIME','MANGA'].includes(mediaType)
        const aniListId = aniListType && provider === 'ANILIST' &&
            /^[1-9]\d{0,9}$/.test(id) && Number(id) <= 2147483647
        const workId = row.catalogEntityId ??
            (sharedKinds.get(String(row.mediaIdentityId)) === mediaType ? row.mediaIdentityId : null)
        return [{
            _id:row._id, title:privateEntry ? row.title : game?.overrides?.title || game?.title || row.title, mediaType, status:row.status, rating:row.rating,
            ...(isOwner && (game || privateGame) && {gameLinks:{
                privatePage:Boolean(privateGame), review:Boolean(privateGame || game?.workState === 'details-under-review'),
                f95:verified.get(id)?.has('F95') ?? false, vndb:verified.get(id)?.has('VNDB') ?? false,
            }}),
            ...((!privateEntry || (isOwner && game)) && {externalId}),
            ...((isOwner || !privateEntry) && aniListId && {aniListId:id}),
            ...(isOwner && reading.has(String(row._id)) && {reading:reading.get(String(row._id))}),
            ...((!privateEntry || isOwner) && !game && workId && {workId:String(workId)}),
            progress:row.progress, progressTotal:row.progressTotal ?? row.totalEpisodes, progressUnit:row.progressUnit,
            image:publicImage(row.image), genres:[...new Set([...facets(row.genres ?? []), ...(gameTags.get(id) ?? [])])].slice(0,80),
            ...(game && {classifications:[...new Set([game.kind,...(game.classifications ?? [])])].filter(kind => ['VN','AVN'].includes(kind))}),
            ...(!privateEntry && row.entityRef?.provider === 'OMNILIST' && !game && {firstPartyReading:true}),
            ...(isOwner && {editable:!privateEntry && Boolean(externalId) &&
                (aniListType ? aniListId : Boolean(game) || provider !== 'OMNILIST')}),
        }]
    })
    res.json({profile:profileHeader(profile), isOwner, rows:entries})
})

module.exports = router
