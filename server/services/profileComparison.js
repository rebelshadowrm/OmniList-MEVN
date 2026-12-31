const Item = require('../models/mediaListItem')
const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const {Page} = require('../models/pageArchive')
const {gameFacets} = require('./gameBrowse')
const {gamePageDetails} = require('./gamePageDetails')
const {catalogRef, normalizeDomain} = require('../utils/entityRef')

const games = new Set(['GAME','VN','AVN'])
const comics = new Set(['MANGA','MANHWA','MANHUA','WEBCOMIC'])
const supported = new Set(['ANIME','BOOK','TV','MOVIE','GAME','MANGA'])
const providers = new Set(['ANILIST','MAL','TMDB','OPENLIBRARY','KITSU','MANGABAKA','MANGAUPDATES'])
const list = value => Array.isArray(value) ? value : []
function medium(kind) {
    kind = normalizeDomain(kind)
    return games.has(kind) ? 'GAME' : comics.has(kind) ? 'MANGA' : kind
}

function label(value) {
    const text = (typeof value === 'string' ? value : value?.name)?.trim?.()
    if (text && text.length <= 80 && /[\p{L}\p{N}]/u.test(text) &&
        !/[\\/]|(?:https?|file):|www\.|[\p{Cc}\p{Cf}]/iu.test(text)) return text
}

// A comparison has no owner-only projection, even on the viewer's side.
// Resolve works by catalog identity, with exact provider references for legacy imports.
async function compareProfiles(viewer, profile, includeAdult) {
    const rows = await Item.find({user:{$in:[viewer,profile]}, companionPrivate:{$ne:true}})
        .select('user title mediaType source externalId sourceId mediaId animeId entityRef catalogEntityId genres rating')
        .sort({_id:1}).lean()
    const ids = [...new Set(rows.map(row => row.catalogEntityId).filter(Boolean).map(String))]
    const works = ids.length ? await Entity.find({_id:{$in:ids},provisionalOwner:null,mergedInto:null,
        ...(!includeAdult && {$or:[{kind:{$nin:[...games]}},{adult:'non-adult'}]})})
        .select('kind title developer overrides.title classifications workState identityRevision +workIntakeKey').lean() : []
    const catalog = new Map(works.map(work => [String(work._id),work]))
    const gameIds = works.filter(work => games.has(work.kind)).map(work => work._id)
    const pageIds = works.filter(work => !games.has(work.kind)).map(work => work._id)
    const [sources, pages] = await Promise.all([
        gameIds.length ? Source.find({entityId:{$in:gameIds}})
            .select('entityId source externalId url lastSuccessAt metadata.title metadata.developer metadata.threadId metadata.threadUrl metadata.sourceType metadata.genres metadata.tags').lean() : [],
        pageIds.length ? Page.find({mediaId:{$in:pageIds}})
            .select('mediaId detail.genres detail.tags.name detail.creators.name detail.staff.edges.role detail.staff.edges.node.name.userPreferred').lean() : [],
    ])
    const sourcesByGame = new Map()
    for (const source of sources) {
        const key = String(source.entityId)
        if (!sourcesByGame.has(key)) sourcesByGame.set(key,[])
        sourcesByGame.get(key).push(source)
    }
    const metadata = new Map()
    for (const id of gameIds) {
        const work = catalog.get(String(id))
        const records = sourcesByGame.get(String(id)) ?? []
        const {classifications, genres} = gameFacets(work,records)
        const {title,developer} = gamePageDetails(work,records)
        metadata.set(String(id),{title, vn:classifications.some(tag => tag === 'AVN' || tag === 'VN'),
            tags:genres, creators:[developer]})
    }
    for (const {mediaId,detail} of pages) {
        if (!metadata.has(String(mediaId))) metadata.set(String(mediaId),{tags:[],creators:[]})
        const {tags,creators} = metadata.get(String(mediaId))
        tags.push(...list(detail?.genres), ...list(detail?.tags))
        creators.push(...list(detail?.creators))
        for (const edge of list(detail?.staff?.edges)) {
            if (/^(original (creator|story|work)|story|story & art|art|author|writer|director|creator|screenplay)$/i.test(edge?.role))
                creators.push(edge.node?.name?.userPreferred)
        }
    }

    const candidates = []
    const aliases = new Map()
    for (const row of rows) {
        const kind = medium(row.mediaType ?? row.entityRef?.domain)
        const id = row.catalogEntityId && String(row.catalogEntityId)
        // A game always needs an eligible public page. Never fall back around
        // a hidden, provisional, mismatched or retired catalog identity.
        if (!supported.has(kind) || (kind === 'GAME' && !id) ||
            (id && (!catalog.has(id) || medium(catalog.get(id).kind) !== kind))) continue
        const provider = row.entityRef?.provider ?? row.source
        const ref = provider && catalogRef({provider,domain:kind,
            externalId:row.entityRef?.externalId ?? row.externalId ?? row.sourceId ?? row.mediaId ?? row.animeId})
        const external = ref && providers.has(ref.provider) && /^[a-z\d_.-]{1,180}$/i.test(ref.externalId)
            && medium(row.entityRef?.domain ?? kind) === kind ? ref : null
        if (!id && !external) continue
        if (id && external) {
            const key = external.key
            aliases.set(key,!aliases.has(key) || aliases.get(key) === id ? id : null)
        }
        candidates.push({row,kind,id,external})
    }

    // Send each facet name once. A large library can have tens of thousands of tag assignments.
    const facets = [], index = new Map(), union = new Map()
    function register(type, names) {
        const values = new Set()
        for (const value of names) {
            const name = label(value)
            if (!name) continue
            const key = type + ':' + name.normalize('NFKC').toLowerCase()
            if (!index.has(key)) index.set(key,facets.push({type,name}) - 1)
            values.add(index.get(key))
        }
        return [...values]
    }
    for (const {row,kind,id,external} of candidates) {
        const workId = id || aliases.get(external.key)
        const key = workId || external.key
        const data = metadata.get(workId)
        const type = data?.vn ? 'VN' : kind
        if (!union.has(key)) union.set(key,{type,title:data?.title || catalog.get(workId)?.title || row.title || 'Untitled',
            ...(workId ? {workId} : {ref:external}), facets:register('creator',data?.creators ?? [])})
        const result = union.get(key)
        result.facets = [...new Set([...result.facets,...register('tag',[...list(row.genres),...list(data?.tags)])])]
        const score = Number.isFinite(row.rating) && row.rating > 0 && row.rating <= 10 ? row.rating : null
        // Missing property = absent. Null = on the list without a score.
        const side = String(row.user) === String(viewer) ? 'you' : 'them'
        result[side] ??= score
    }
    return {facets,works:[...union.values()]}
}

module.exports = {compareProfiles}
