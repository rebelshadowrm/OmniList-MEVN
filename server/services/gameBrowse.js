const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const Item = require('../models/mediaListItem')
const {verifiedGameSource,gameEvidenceProjection} = require('./gamePageDetails')
const {GameError, text} = require('../utils/gameInput')

const normalize = value => value.trim().normalize('NFKC').toLowerCase()
const array = value => Array.isArray(value) ? value : []
const typeTags = new Set(['vn','visual novel','visual novels','avn','adult visual novel','kinetic novel'])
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
    if (!kinds.size && !(game.identityRevision>1) && !verified.some(row=>['STEAM','IGDB','VNDB'].includes(row.source)) &&
        verified.some(row=>row.source==='F95' && row.metadata.sourceType==='14') &&
        narrative.some(tag=>names.has(tag)) && !gameplay.some(tag=>names.has(tag))) kinds.add('VN')
    const communityRating = {source:'OMNILIST',average:rating?.average ?? null,count:rating?.count ?? 0,scale:10}
    const provider = verified.find(({metadata:{rating}})=>Number.isFinite(rating?.average) &&
        Number.isFinite(rating.scale) && rating.scale>0 && rating.average>=0 && rating.average<=rating.scale)
    const providerRating = provider ? {...provider.metadata.rating,source:provider.source} : null
    const score = communityRating.count ? communityRating : providerRating
    return {classifications:[...kinds],genres:[...names.values()],communityRating,providerRating,
        averageScore:score ? Math.round(score.average*100/score.scale) : null}
}

function ratingStages(ids) {
    return [
        {$match:{catalogEntityId:ids ? {$in:ids} : {$type:'objectId'},rating:{$gt:0,$lte:10},companionPrivate:{$ne:true}}},
        {$group:{_id:{game:'$catalogEntityId',user:'$user'},rating:{$max:'$rating'}}},
        {$group:{_id:'$_id.game',average:{$avg:'$rating'},count:{$sum:1}}},
    ]
}

async function communityRatings(ids) {
    if (ids && !ids.length) return new Map()
    const rows = await Item.aggregate(ratingStages(ids))
    return new Map(rows.map(row=>[String(row._id),row]))
}

// Old desktop imports often have only an F95 engine and descriptive tags.
// This is a browse fallback, never a change to the work or its age rating.
const narrative = ['male protagonist','female protagonist','multiple protagonist','futa/trans protagonist']
const gameplay = ['platformer','puzzle','rpg','shooter','strategy','turn based combat','side-scroller','management','simulator']
const intersects = (field, values) => ({$gt:[{$size:{$setIntersection:[field,values]}},0]})
const list = path => ({$cond:[{$isArray:path},path,[]]})

function category(classification) {
    const visual = {$or:[
        {$in:['$kind',['VN','AVN']]},intersects(list('$classifications'),['VN','AVN']),
        {$and:[
            {$not:[{$gt:['$identityRevision',1]}]},
            {$or:[{$in:['VNDB','$providers.source']},intersects('$keys',[...typeTags])]},
        ]},
        {$and:[
            {$not:[{$gt:['$identityRevision',1]}]},
            {$not:[intersects('$providers.source',['STEAM','IGDB','VNDB'])]},
            {$in:['14','$providers.metadata.sourceType']},
            intersects('$keys',narrative),{$not:[intersects('$keys',gameplay)]},
        ]},
    ]}
    if (classification==='AVN') return {$or:[{$eq:['$kind','AVN']},{$in:['AVN',list('$classifications')]}]}
    return classification==='VN' ? visual : {$not:[visual]}
}

// Sort and paginate inside Mongo. Never transfer the entire set of provider
// tags, descriptions or rating histories to the web process for a 20-card page.
function providerScore() {
    const valid = {$filter:{input:'$providers',as:'p',cond:{$and:[
        {$isNumber:'$$p.metadata.rating.average'},{$isNumber:'$$p.metadata.rating.scale'},
        {$gt:['$$p.metadata.rating.scale',0]},{$gte:['$$p.metadata.rating.average',0]},
        {$lte:['$$p.metadata.rating.average','$$p.metadata.rating.scale']},
    ]}}}
    const fallback = {$divide:[{$multiply:['$$best.metadata.rating.average',100]},'$$best.metadata.rating.scale']}
    return {$let:{vars:{
        best:{$first:{$sortArray:{input:valid,sortBy:{priority:1}}}},
    },in:{$cond:['$$best',{$floor:{$add:[0.5,fallback]}},-1]}}}
}

// Join public averages to eligible candidates on the database. This keeps
// the score query independent of the number of ratings sent over the wire.
// Only rows from the catalog branch carry tags (including the empty array).
function scoreStages() {
    return [
        {$project:{tags:1,keys:1,providerScore:providerScore()}},
        {$unionWith:{coll:Item.collection.name,pipeline:ratingStages()}},
        {$group:{_id:'$_id',tags:{$max:'$tags'},keys:{$max:'$keys'},providerScore:{$max:'$providerScore'},
            average:{$max:'$average'},count:{$max:'$count'}}},
        {$match:{tags:{$type:'array'}}},
        {$set:{score:{$cond:['$count',{$floor:{$add:[0.5,{$multiply:['$average',10]}]}},'$providerScore']}}},
    ]
}

// The grid needs a short synopsis and source identifiers, not full changelogs,
// release history or provider payloads. Detail and legacy search are unchanged.
function cardSources(ids) {
    const description = '$metadata.description'
    return Source.aggregate([
        {$match:{entityId:{$in:ids}}},
        {$project:{entityId:1,source:1,externalId:1,url:1,lastSuccessAt:1,
            'metadata.title':1,'metadata.threadId':1,'metadata.threadUrl':1,'metadata.sourceType':1,
            'metadata.tags':1,'metadata.genres':1,'metadata.rating':1,'metadata.developer':1,
            'metadata.image':1,'metadata.historical':1,'metadata.currentVersion':1,'metadata.steamAppId':1,
            'metadata.description':{$cond:[{$eq:[{$type:description},'string']},{$substrCP:[description,0,600]},'']},
        }},
    ])
}

async function browseGames(query,classification,page,{genre,exclude,sort,cards=false}) {
    const order = sort==='score' ? {score:-1} : sort==='title' ? {name:1} : {added:-1}
    const matchTags = [
        ...(genre.length ? [{$match:{keys:{$all:genre}}}] : []),
        ...(exclude.length ? [{$match:{keys:{$nin:exclude}}}] : []),
    ]
    const tags = {$reduce:{input:'$providers',initialValue:[],in:{$setUnion:[
        '$$value',list('$$this.metadata.genres'),list('$$this.metadata.tags'),
    ]}}}
    const [result] = await Entity.aggregate([
        {$match:query},
        {$project:{name:{$toLower:'$title'},kind:1,classifications:1,identityRevision:1,added:{$ifNull:['$createdAt',{$toDate:'$_id'}]}}},
        // Keep a plain indexed equality join. A correlated subpipeline forces
        // a separate metadata query for every eligible game on Atlas.
        {$lookup:{from:Source.collection.name,localField:'_id',foreignField:'entityId',as:'records'}},
        {$set:{providers:{$map:{
            input:{$filter:{input:'$records',as:'record',cond:gameEvidenceProjection('$$record.').title}},
            as:'record',in:{source:'$$record.source',priority:{$indexOfArray:[priority,'$$record.source']},
                metadata:{tags:'$$record.metadata.tags',genres:'$$record.metadata.genres',
                    rating:'$$record.metadata.rating',sourceType:'$$record.metadata.sourceType'}},
        }}}},
        {$unset:'records'},
        {$set:{tags:{$map:{input:{$filter:{input:tags,as:'t',cond:{$eq:[{$type:'$$t'},'string']}}},
            as:'t',in:{$trim:{input:'$$t'}}}}}},
        {$set:{keys:{$map:{input:'$tags',as:'t',in:{$toLower:'$$t'}}}}},
        ...(classification ? [{$match:{$expr:category(classification)}}] : []),
        ...(sort==='score' ? scoreStages() : []),
        {$facet:{
            names:[{$unwind:'$tags'},{$group:{_id:'$tags'}}],
            rows:[...matchTags,
                {$sort:{...order,_id:1}},{$skip:(page-1)*20},{$limit:21},{$project:{_id:1,average:1,count:1}}],
        }},
    ])
    const ids=result.rows.slice(0,20).map(r=>r._id)
    const names=new Map()
    for(const {_id:name} of result.names) if(name && name.length<=100) names.set(normalize(name),name)
    const [games,sources,scores] = ids.length ? await Promise.all([
        Entity.find({...query,_id:{$in:ids}}).select('+packageCover +workIntakeKey').lean(),
        cards ? cardSources(ids) : Source.find({entityId:{$in:ids}}).lean(),
        sort==='score' ? new Map(result.rows.filter(row=>row.count).map(row=>[String(row._id),row])) : communityRatings(ids),
    ]) : [[],[],new Map()]
    const byId = new Map(games.map(game=>[String(game._id),game]))
    return {games:ids.map(id=>byId.get(String(id))).filter(Boolean),sources,ratings:scores,
        more:result.rows.length>20,genres:[...names.values()].sort((a,b)=>a.localeCompare(b))}
}
module.exports = {browseCategory:category,browseOptions,gameFacets,browseGames,communityRatings}
