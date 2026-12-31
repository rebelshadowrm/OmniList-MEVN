const express = require('express')
const User = require('../../models/user/user')
const {listProgress, publicListProgress} = require('../../utils/readingPosition')
const {Page} = require('../../models/pageArchive')
const {own} = require('../../services/pageArtwork')
const {coverPath} = require('../../services/gameCatalog')
const {gameFacets} = require('../../services/gameBrowse')
const Item = require('../../models/mediaListItem')
const Source = require('../../models/entitySource')
const Entity = require('../../models/catalogEntity')
const authenticate = require('../../security/authenticateToken')
const {visibleGameRecords} = require('../../utils/gameVisibility')
const {compareProfiles} = require('../../services/profileComparison')
const {gamePageDetails,gameDescriptionProjection,reviewedDescriptionExpression,verifiedGameSource} = require('../../services/gamePageDetails')

const profilePage = require('../../services/profilePage')
const router = express.Router()
const imageHosts = new Set(['s4.anilist.co', 's3.anilist.co', 'image.tmdb.org', 'covers.openlibrary.org',
    'media.kitsu.io','media.kitsu.app','images.mangaupdates.com','cdn.mangaupdates.com','cdn.myanimelist.net','cdn.mangabaka.dev'])
const publicFields = 'title mediaType source externalId mediaId sourceId animeId entityRef catalogEntityId status rating progress progressTotal totalEpisodes progressUnit image genres companionPrivate'

function publicImage(value, catalogOnly = true) {
    if (catalogOnly && own.test(value)) return value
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

router.get('/:username/compare', async (req, res, next) => {
    if (!req.user) return res.status(401).json({message:'Sign in to compare profiles'})
    try {
        const {username} = req.params
        const viewer = req.user.user._id
        const [account, profile] = await Promise.all([
            User.findById(viewer).select('status showAdultGames').lean(),
            username.length <= 128 && User.findOne({userName:username,profilePrivate:{$ne:true}}).select('status').lean(),
        ])
        if (!account || (account.status ?? 'OK') !== 'OK') return res.status(403).json({message:'Account unavailable'})
        if (!profile || (profile.status ?? 'OK') !== 'OK') return res.status(404).json({message:'Profile unavailable'})
        if (String(profile._id) === viewer) return res.status(400).json({message:'Choose another profile to compare'})
        const includeAdult = account.showAdultGames === true && req.query.includeAdult === 'true'
        res.set('Cache-Control','private, no-store').json(await compareProfiles(account._id,profile._id,includeAdult))
    } catch (error) { next(error) }
})

router.get('/:username', async (req, res) => {
    if (req.params.username.length > 128) return res.sendStatus(404)
    const profile = await User.findOne({userName:req.params.username})
        .select('userName status img imgAlt bgImg profilePrivate userPreferences.themes.profileTheme').lean()
    if (!profile || (profile.status ?? 'OK') !== 'OK') return res.sendStatus(404)
    const signedIn = Boolean(req.user)
    const isOwner = req.user?.user?._id === String(profile._id)
    if (!isOwner && profile.profilePrivate) return res.status(404).json({message:'Profile unavailable'})
    const header = {profile:profileHeader(profile), isOwner}
    if (req.query.header === '1') return res.json(header)
    const includeAdult = signedIn && req.query.includeAdult === 'true'
    const filter = {user:profile._id, ...(!isOwner && {companionPrivate:{$ne:true}})}
    const {ids,...paging} = req.query.page ? await profilePage(filter,isOwner,includeAdult,req.query) : {}
    if (ids) filter._id = {$in:ids}
    const rows = await Item.find(filter)
        .select(publicFields + ' companion.completedChapter companion.progressOrigin' +
            (isOwner ? ' +mediaIdentityId companion.resumeChapter' : '')).lean()
    // Older companion imports can have a shared identity but no website catalogEntityId.
    // Only use a shared work of the right kind as a fallback for non-AniList titles.
    const fallbackIds = isOwner ? rows.filter(row => !row.catalogEntityId && row.mediaIdentityId &&
        ['ANIME','MANGA'].includes(row.mediaType) && (row.entityRef?.provider ?? row.source) !== 'ANILIST')
        .map(row => row.mediaIdentityId) : []
    const fallbackWorks = fallbackIds.length ? await Entity.find({_id:{$in:fallbackIds}, provisionalOwner:null,
        mergedInto:null, kind:{$in:['ANIME','MANGA']}}).select('kind').lean() : []
    const sharedKinds = new Map(fallbackWorks.map(work => [String(work._id), work.kind]))
    const games = rows.filter(row => ['GAME','VN','AVN'].includes(row.mediaType))
    if (ids) {
        const order = new Map(ids.map((id,i)=>[String(id),i]))
        rows.sort((a,b)=>order.get(String(a._id))-order.get(String(b._id)))
    }
    const publicGames = await visibleGameRecords(games, isOwner || includeAdult)
    const allowedGames = new Set(publicGames)
    const privateIds = isOwner ? games.filter(row => row.companionPrivate && !row.catalogEntityId && row.mediaIdentityId)
        .map(row => row.mediaIdentityId) : []
    const privateGames = privateIds.length ? await Entity.find({_id:{$in:privateIds},kind:'GAME',provisionalOwner:profile._id,
        mergedInto:null,workState:'details-under-review',localKey:/^desktop-install:[a-f0-9]{64}$/}).select('_id').lean() : []
    const installed = new Set(privateGames.map(work => String(work._id)))
    const gameIds = [...new Map(publicGames.filter(row => row.catalogEntityId)
        .map(row => [String(row.catalogEntityId),row.catalogEntityId])).values()]
    const [editions, sources] = gameIds.length ? await Promise.all([
        Entity.aggregate([{$match:{_id:{$in:gameIds},provisionalOwner:null,mergedInto:null}},
            {$project:{kind:1,adult:1,packageCover:1,classifications:1,workState:1,title:1,identityRevision:1,workIntakeKey:1,
                'overrides.title':1,'overrides.description':gameDescriptionProjection(reviewedDescriptionExpression('$$ROOT'))}}]),
        Source.aggregate([{$match:{entityId:{$in:gameIds}}},
            {$project:{entityId:1,source:1,externalId:1,url:1,lastSuccessAt:1,'metadata.title':1,
                'metadata.image':1,'metadata.historical':1,'metadata.genres':1,'metadata.tags':1,'metadata.sourceType':1,'metadata.threadId':1,'metadata.threadUrl':1,
                'metadata.description':gameDescriptionProjection('$metadata.description')}}]),
    ]) : [[], []]
    const sourcesByGame = new Map()
    const gameTags = new Map()
    const verified = new Map()
    for (const source of sources) {
        const id = String(source.entityId)
        if (!sourcesByGame.has(id)) sourcesByGame.set(id,[])
        sourcesByGame.get(id).push(source)
        if (verifiedGameSource(source)) {
            if (!verified.has(id)) verified.set(id,new Set())
            verified.get(id).add(source.source)
        }
    }
    const byId = new Map(editions.map(edition => {
        const id = String(edition._id)
        const records = sourcesByGame.get(id) ?? []
        const {title,workState} = gamePageDetails(edition,records)
        const {genres,classifications} = gameFacets(edition,records)
        gameTags.set(id,facets(genres))
        const image = coverPath(edition,records,includeAdult) || undefined
        return [id,{kind:edition.kind,title,workState,classifications,image}]
    }))
    // Resolve covers in one narrow query, without loading saved locations or full pages.
    const pageIds = rows.filter(row => !['GAME','VN','AVN'].includes(row.mediaType))
        .map(row => row.catalogEntityId ?? (sharedKinds.has(String(row.mediaIdentityId)) && row.mediaIdentityId)).filter(Boolean)
    const pages = pageIds.length ? await Page.find({mediaId:{$in:pageIds}})
        .select('mediaId detail.coverImage.large detail.coverImage.extraLarge detail.coverImage.medium').lean() : []
    const covers = new Map()
    for (const page of pages) {
        const cover = page.detail?.coverImage
        const image = publicImage(cover?.large) || publicImage(cover?.extraLarge) || publicImage(cover?.medium)
        const key = String(page.mediaId)
        if (image && (!covers.has(key) || own.test(image))) covers.set(key, image)
    }
    const gameRows = new Set(games)
    const entries = rows.flatMap(row => {
        const game = byId.get(String(row.catalogEntityId))
        const privateGame = isOwner && gameRows.has(row) && row.companionPrivate && installed.has(String(row.mediaIdentityId))
        if (gameRows.has(row) && !privateGame && (!allowedGames.has(row) || !game)) return []
        const mediaType = game || privateGame ? 'GAME' : row.entityRef?.domain ?? row.mediaType ?? 'ANIME'
        const id = String(game ? row.catalogEntityId : row.entityRef?.externalId ?? row.externalId ?? row.sourceId ?? row.mediaId ?? row.animeId ?? '')
        const externalId = /^[a-z\d_.-]{1,180}$/i.test(id) ? id : undefined
        const privateEntry = row.companionPrivate === true
        const progress = isOwner ? listProgress(row) : publicListProgress(row)
        // Navigation and permission to edit a tracking record are independent.
        // An ID from MAL or Kitsu is not interchangeable with an AniList ID.
        const provider = row.entityRef?.provider ?? row.source
        const aniListType = ['ANIME','MANGA'].includes(mediaType)
        const aniListId = aniListType && provider === 'ANILIST' &&
            /^[1-9]\d{0,9}$/.test(id) && Number(id) <= 2147483647
        const workId = row.catalogEntityId ??
            (sharedKinds.get(String(row.mediaIdentityId)) === mediaType ? row.mediaIdentityId : null)
        return [{
            _id:row._id, title:privateEntry ? row.title : game?.title || row.title, mediaType, status:row.status, rating:row.rating,
            ...(isOwner && (game || privateGame) && {gameLinks:{
                privatePage:Boolean(privateGame), review:Boolean(privateGame || game?.workState === 'details-under-review'),
                f95:verified.get(id)?.has('F95') ?? false, vndb:verified.get(id)?.has('VNDB') ?? false,
            }}),
            ...((!privateEntry || (isOwner && game)) && {externalId}),
            ...((isOwner || !privateEntry) && aniListId && {aniListId:id}),
            ...((!privateEntry || isOwner) && !game && workId && {workId:String(workId)}),
            progress, progressTotal:row.progressTotal ?? row.totalEpisodes, progressUnit:row.progressUnit,
            image:game ? game.image : covers.get(String(workId)) || publicImage(row.image), genres:[...new Set([...facets(row.genres ?? []), ...(gameTags.get(id) ?? [])])].slice(0,80),
            ...(game && {classifications:[...new Set([game.kind,...(game.classifications ?? [])])].filter(kind => ['VN','AVN'].includes(kind))}),
            ...(!privateEntry && row.entityRef?.provider === 'OMNILIST' && !game && {firstPartyReading:true}),
            ...(isOwner && {editable:(aniListType && Boolean(workId)) || !privateEntry && Boolean(externalId) &&
                (aniListType ? aniListId : Boolean(game) || provider !== 'OMNILIST')}),
        }]
    })
    res.json({...header, ...paging, rows:entries})
})

module.exports = router
