const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const Item = require('../models/mediaListItem')
const {verifiedGameSource} = require('./gamePageDetails')
const {GameError, text} = require('../utils/gameInput')

const normalize = value => value.trim().normalize('NFKC').toLowerCase()
const array = value => Array.isArray(value) ? value : []
const typeTags = new Set(['vn','visual novel','visual novels','avn','adult visual novel'])
const priority = ['F95','VNDB','STEAM','IGDB']

function browseOptions(query) {
    function terms(key) {
        const value = query[key] ?? query[key+'[]']
        if (!value) return []
        const list = Array.isArray(value) ? value : [value]
        if (list.length > 20) throw new GameError('Select up to 20 genres')
        return [...new Set(list.map(entry=>normalize(text(entry,100,key))).filter(Boolean))].sort()
    }
    const sort = ['title','score','added'].includes(query.sort) ? query.sort : 'added'
    return {genre:terms('genre'),exclude:terms('exclude'),sort}
}

function gameFacets(game,sources,rating) {
    const verified = sources.filter(source=>verifiedGameSource(source) &&
        (!game._id || String(game._id)===String(source.entityId)))
        .sort((a,b)=>priority.indexOf(a.source)-priority.indexOf(b.source))
    const names = new Map()
    const kinds = new Set(array(game.classifications))
    if (game.kind==='VN' || game.kind==='AVN') kinds.add(game.kind)
    for (const {source,metadata} of verified) {
        for (const tag of [...array(metadata.genres),...array(metadata.tags)]) {
            if (typeof tag!=='string' || !tag.trim() || tag.length>100) continue
            names.set(normalize(tag),tag.trim())
        }
        // The F95 numeric type can be an engine (14 is Ren'Py). Never
        // classify from that alone. Preserve later catalog review decisions.
        if (!kinds.size && !(game.identityRevision>1) &&
            (source==='VNDB' || [...names.keys()].some(name=>typeTags.has(name)))) kinds.add('VN')
    }
    const communityRating = {source:'OMNILIST',average:rating?.average ?? null,count:rating?.count ?? 0,scale:10}
    const provider = verified.find(({metadata:{rating}})=>Number.isFinite(rating?.average) &&
        Number.isFinite(rating.scale) && rating.scale>0 && rating.average>=0 && rating.average<=rating.scale)
    const providerRating = provider ? {...provider.metadata.rating,source:provider.source} : null
    const score = communityRating.count ? communityRating : providerRating
    return {classifications:[...kinds],genres:[...names.values()],communityRating,providerRating,
        averageScore:score ? Math.round(score.average*100/score.scale) : null}
}

async function communityRatings(ids) {
    if (!ids.length) return new Map()
    const rows = await Item.aggregate([
        {$match:{catalogEntityId:{$in:ids},rating:{$gt:0,$lte:10},companionPrivate:{$ne:true}}},
        {$group:{_id:{game:'$catalogEntityId',user:'$user'},rating:{$max:'$rating'}}},
        {$group:{_id:'$_id.game',average:{$avg:'$rating'},count:{$sum:1}}},
    ])
    return new Map(rows.map(row=>[String(row._id),row]))
}

// Cache only public provider facets, never list ratings, search results or
// eligibility. Check current entity visibility and source revisions on every
// request, including pages loaded by the intersection observer.
const facetCache = new Map()
const facetLimit = 4096
const facetLifetime = 45_000

async function browseRecords(query) {
    const games = await Entity.find(query).select('title kind classifications identityRevision createdAt updatedAt').lean()
    if (!games.length) return games
    const sourceVersions = await Source.find({entityId:{$in:games.map(game=>game._id)}})
        .select('entityId updatedAt').lean()
    const versions = new Map()
    for (const row of sourceVersions) {
        const id = String(row.entityId)
        if (!versions.has(id)) versions.set(id,[])
        versions.get(id).push(row._id+':'+(+row.updatedAt))
    }
    const missing = new Map()
    const now = Date.now()
    for (const record of games) {
        const id = String(record._id)
        const stamp = JSON.stringify([+record.updatedAt,record.identityRevision,record.kind,record.classifications,
            versions.get(id)?.sort()])
        const entry = facetCache.get(id)
        if (entry?.stamp === stamp && entry.expires > now) record.facets = entry.facets
        else missing.set(id,{record,stamp,sources:[]})
    }
    if (missing.size) {
        const rows = await Source.find({entityId:{$in:[...missing.keys()]}})
            .select('entityId source externalId url lastSuccessAt metadata.title metadata.genres metadata.tags '+
                'metadata.threadId metadata.threadUrl metadata.rating').lean()
        for (const row of rows) missing.get(String(row.entityId)).sources.push(row)
        for (const [id,{record,stamp,sources}] of missing) {
            const {genres,classifications,averageScore} = gameFacets(record,sources)
            record.facets = {genres,keys:genres.map(normalize),classifications,averageScore}
            facetCache.delete(id)
            if (facetCache.size>=facetLimit) facetCache.delete(facetCache.keys().next().value)
            facetCache.set(id,{stamp,facets:record.facets,expires:now+facetLifetime})
        }
    }
    return games
}

async function browseGames(query,classification,page,{genre,exclude,sort}) {
    const records = await browseRecords(query)
    const options = new Map()
    const candidates = []
    for (const record of records) {
        const {genres,classifications,averageScore,keys} = record.facets
        const vn = classifications.some(kind=>kind==='VN' || kind==='AVN')
        if (classification==='GAME' && vn || classification==='VN' && !vn ||
            classification==='AVN' && !classifications.includes('AVN')) continue
        genres.forEach((tag,i)=>options.set(keys[i],tag))
        if (genre.some(tag=>!keys.includes(tag)) || exclude.some(tag=>keys.includes(tag))) continue
        candidates.push({id:record._id,title:record.title ?? '',score:averageScore ?? -1,
            added:+(record.createdAt ?? record._id.getTimestamp())})
    }
    const ratings = sort==='score' ? await communityRatings(candidates.map(item=>item.id)) : null
    if (ratings) for (const row of candidates) {
        const rating = ratings.get(String(row.id))
        if (rating) row.score = Math.round(rating.average*10)
    }
    candidates.sort((a,b)=>(sort==='score' ? b.score-a.score : sort==='title' ?
        a.title.localeCompare(b.title,'en',{sensitivity:'base'}) : b.added-a.added) || String(a.id).localeCompare(String(b.id)))
    const ids = candidates.slice((page-1)*20,page*20).map(item=>item.id)
    const [games,sources,scores] = await Promise.all([
        Entity.find({...query,_id:{$in:ids}}).select('+packageCover +workIntakeKey').lean(),
        Source.find({entityId:{$in:ids}}).lean(),
        ratings ?? communityRatings(ids),
    ])
    const byId = new Map(games.map(game=>[String(game._id),game]))
    return {games:ids.map(id=>byId.get(String(id))).filter(Boolean),sources,ratings:scores,
        more:candidates.length>page*20,genres:[...options.values()].sort((a,b)=>a.localeCompare(b))}
}
module.exports = {browseOptions,gameFacets,browseGames,communityRatings}
