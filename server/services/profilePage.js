const Item = require('../models/mediaListItem')
const Source = require('../models/entitySource')
const Entity = require('../models/catalogEntity')
const {gameEvidenceProjection,gameTitleExpression,gameWorkStateExpression} = require('./gamePageDetails')
const {browseCategory} = require('./gameBrowse')

const size = 40
const statuses = {
    planning:['planning'],watching:['watching','reading','playing','repeating'],
    'caught-up':['caught-up'],completed:['completed'],'on-hold':['on-hold','paused'],dropped:['dropped'],
}
const groups = {manga:['MANGA','MANHWA','MANHUA','WEBCOMIC'],tv:['TV'],movie:['MOVIE'],book:['BOOK'],anime:['ANIME']}
const isGame = {$in:['$mediaType',['GAME','VN','AVN']]}
const list = value => ({$cond:[{$isArray:value},value,[]]})
const published = {$and:[
    {$ne:[{$type:'$work._id'},'missing']},{$not:['$work.provisionalOwner']},{$not:['$work.mergedInto']},
]}

// Sort on the same numeric position exposed by readingPosition, without
// retrieving a reader's URL or showing personal resume points to visitors.
function readingProgress(owner) {
    const number = path => ({$let:{vars:{m:{$regexFind:{input:{$convert:{input:path,to:'string',onError:'',onNull:''}},
        regex:/^(?:ch(?:apter)?[ ._-]*)?(\d+(?:\.\d+)?)$/i}}},in:{
        $convert:{input:{$first:'$$m.captures'},to:'double',onError:null,onNull:null},
    }}})
    const reader = {$eq:['$companion.progressOrigin','reader']}
    const completed = number('$companion.completedChapter')
    const observed = owner ? {$max:{$filter:{input:[completed,number('$companion.resumeChapter')],cond:{$lte:['$$this',1e9]}}}} : completed
    return {$cond:[{$or:[
        {$ne:['$progressUnit','chapters']},{$eq:['$companion.progressOrigin','manual']},
        {$and:[{$gt:['$progress',0]},{$not:[reader]}]},
    ]},'$progress',{$ifNull:[observed,owner?'$progress':{$cond:[reader,-1,'$progress']}]}]}
}

function gameStages(owner,includeAdult) {
    // Resolve visibility before any totals, genres or IDs leave the database.
    return [
        {$set:{gameId:{$cond:[isGame,{$ifNull:['$catalogEntityId',owner?'$mediaIdentityId':null]},null]}}},
        {$lookup:{from:Entity.collection.name,localField:'gameId',foreignField:'_id',as:'editions'}},
        {$set:{work:{$first:'$editions'}}},{$unset:'editions'},
        {$match:{$expr:{$or:[
            {$not:[isGame]},
            {$and:[published,{$eq:['$catalogEntityId','$work._id']},owner||includeAdult||{$eq:['$work.adult','non-adult']}]},
            {$and:[owner,'$companionPrivate',{$not:['$catalogEntityId']},{$eq:['$work.provisionalOwner','$user']},
                {$not:['$work.mergedInto']},{$eq:['$work.kind','GAME']},{$eq:['$work.workState','details-under-review']},
                {$regexMatch:{input:{$ifNull:['$work.localKey','']},regex:/^desktop-install:[a-f0-9]{64}$/}}]},
        ]}}},
        {$lookup:{from:Source.collection.name,localField:'gameId',foreignField:'entityId',as:'records'}},
        {$set:{
            kind:'$work.kind',identityRevision:'$work.identityRevision',classifications:'$work.classifications',
            providers:{$map:{input:{$sortArray:{input:{$filter:{input:'$records',as:'row',
                cond:{$and:[published,gameEvidenceProjection('$$row.').title]}}},sortBy:{externalId:1}}},as:'row',
                in:{source:'$$row.source',provider:'$$row.source',title:'$$row.metadata.title',
                    evidence:gameEvidenceProjection('$$row.'),metadata:{sourceType:'$$row.metadata.sourceType'},
                    tags:{$setUnion:[list('$$row.metadata.tags'),list('$$row.metadata.genres')]}}}},
        }},
        {$unset:'records'},
        {$set:{tags:{$reduce:{input:'$providers',initialValue:[],in:{$setUnion:['$$value','$$this.tags']}}},
            title:{$cond:[{$and:[isGame,published,{$not:['$companionPrivate']}]},gameTitleExpression(),'$title']},
            review:{$eq:[gameWorkStateExpression(),'details-under-review']},
            f95:{$in:['F95','$providers.source']},vndb:{$in:['VNDB','$providers.source']}}},
        {$set:{keys:{$map:{input:{$filter:{input:'$tags',cond:{$eq:[{$type:'$$this'},'string']}}},
            in:{$toLower:{$trim:{input:'$$this'}}}}}}},
        {$set:{novel:{$and:[isGame,browseCategory('VN')]}}},
        {$unset:['work','providers','keys']},
    ]
}

function ordering(sort,secondary) {
    const key = String(sort).split('-')[0]
    const order = {}
    const add = field => {
        order[field+'Missing']=1
        order[field]=field===key && sort===key+'-asc' ? 1 : -1
    }
    if (key==='rating'||key==='progress') add(key)
    if (key==='type') order.domain=sort==='type-desc'?-1:1
    if (key!=='title' && secondary!==key && ['rating','progress'].includes(secondary)) add(secondary)
    order.name=(key==='title'?sort:secondary)==='title-desc'?-1:1
    order._id=1
    return order
}

const sourceFilters = {
    review:{review:true},complete:{review:false},both:{vndb:true,f95:true},neither:{vndb:false,f95:false},
    f95:{f95:true,vndb:false},vndb:{vndb:true,f95:false},'no-f95':{f95:false},'no-vndb':{vndb:false},
}

async function profilePage(filter,owner,includeAdult,params) {
    const {medium,sort,secondary,rating,status,links,source} = params
    const page=Math.max(1,Math.min(10000,parseInt(params.page,10)||1))
    const gameOnly=['game','vn'].includes(medium)
    const nonGame=Object.hasOwn(groups,medium)
    const term=typeof params.search==='string'?params.search.slice(0,240).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,''):''
    const genre=[params.genre??params['genre[]']].flat().filter(g=>typeof g==='string'&&g.length<=80).slice(0,80)
    const match = {}
    if (rating==='rated') match.rating={$gt:0}
    if (rating==='unrated') match.rating={$not:{$gt:0}}
    if (typeof rating==='string' && /^(?:[1-9]|10)(?:-plus)?$/.test(rating)) {
        match.rating=rating.endsWith('plus')?{$gte:parseInt(rating,10),$lte:10}:Number(rating)
    }
    if (params.withTotal==='true') match.total={$gt:0}
    if (genre.length) match.genres={$all:genre}
    const statusMatch = Object.hasOwn(statuses,status)?{status:{$in:statuses[status]}}:
        status==='other'?{status:{$nin:Object.values(statuses).flat()}}:{}
    const [result]=await Item.aggregate([
        {$match:filter},
        {$set:{domain:{$cond:[isGame,'GAME',{$ifNull:['$entityRef.domain','$mediaType','ANIME']}]}}},
        ...(nonGame?[{$match:{domain:{$in:groups[medium]}}}]:[
            ...(gameOnly?[{$match:{domain:'GAME'}}]:[]),
            ...gameStages(owner,includeAdult),
            ...(gameOnly?[{$match:{novel:medium==='vn'}}]:[]),
        ]),
        {$project:{title:1,name:{$toLower:'$title'},domain:1,review:1,vndb:1,f95:1,status:1,rating:1,
            progress:readingProgress(owner),total:{$ifNull:['$progressTotal','$totalEpisodes']},
            genres:{$filter:{input:{$setUnion:[list('$genres'),list('$tags')]},cond:{$cond:[
                {$eq:[{$type:'$$this'},'string']},{$and:[
                    {$lte:[{$strLenCP:'$$this'},80]},{$regexMatch:{input:'$$this',regex:/[\p{L}\p{N}]/u}},
                    {$not:[{$regexMatch:{input:'$$this',regex:/[\\/]|(?:https?|file):|www\.|[\p{Cc}\p{Cf}]/iu}}]},
                ]},false]}}}}},
        ...(term?[{$match:{$expr:{$anyElementTrue:[{$map:{input:{$concatArrays:[['$title'],'$genres']},in:{$gte:[
            {$indexOfCP:[{$reduce:{input:{$regexFindAll:{input:{$toLower:'$$this'},regex:/[\p{L}\p{N}]+/u}},
                initialValue:'',in:{$concat:['$$value','$$this.match']}}},{$literal:term}]},0]}}}]}}}]:[]),
        {$facet:{
            genres:nonGame||gameOnly?[{$unwind:'$genres'},{$group:{_id:'$genres'}}]:[{$limit:1},{$match:{_id:null}}],
            matches:[{$match:match},
                ...(owner&&gameOnly?[links,source].filter(s=>Object.hasOwn(sourceFilters,s)).map(s=>({$match:sourceFilters[s]})):[]),
                {$set:{eligible:statusMatch.status?(status==='other'?{$not:[{$in:['$status',statusMatch.status.$nin]}]}:
                    {$in:['$status',statusMatch.status.$in]}):true,
                    progressMissing:{$not:[{$gte:['$progress',0]}]},ratingMissing:{$not:[{$gt:['$rating',0]}]}}},
                {$sort:ordering(sort,secondary)},
                {$group:{_id:null,statuses:{$addToSet:'$status'},ids:{$push:{$cond:['$eligible','$_id','$$REMOVE']}}}},
                {$project:{statuses:1,count:{$size:'$ids'},ids:{$slice:['$ids',(page-1)*size,size]}}},
            ],
        }},
    ])
    const {ids=[],count=0,statuses:visible=[]}=result.matches[0]??{}
    return {ids,count,page,statuses:visible,genres:result.genres.map(g=>g._id).sort(),more:page*size<count}
}

module.exports = profilePage
