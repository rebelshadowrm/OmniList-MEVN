// Only return candidates for the normal companion reconciler. Querying a page
// must not transfer every list item, saved projection and catalog snapshot to
// the web process. All reads use the same owner-fenced transaction.
const {Types} = require('mongoose')
const {listProgress} = require('../utils/readingPosition')
const {Change, Reference} = require('../models/companion')
const Item = require('../models/mediaListItem')
const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const {gameKinds} = require('../utils/companionInput')
const {gameEvidenceProjection,gameWorkStateExpression,gameTitleExpression} = require('./gamePageDetails')
const {defaults} = require('../utils/listTransferFormats')

const or = (field, fallback = null) => ({$ifNull:[field, fallback]})
const choose = (condition, yes, no) => ({$cond:[condition,yes,no]})
const eq = (a,b) => ({$eq:[a,b]})
const same = (a,b) => eq(or(a),or(b))
const natural = value => choose({$gte:[value,0]},value,null)
const unit = {$switch:{
    branches:Object.entries(defaults).map(([key,[,name]])=>({case:eq('$mediaType',key),then:name})),
    default:'episodes',
}}

function sameVersion(item, saved) {
    const original = '$'+item
    const previous = '$old.'+saved
    return choose(or(original+'.value',false),{$and:[
        same(original+'.value',previous+'.value'),
        same(original+'.channel',previous+'.channel'),
        same(original+'.platform',previous+'.platform'),
        same({$toString:original+'.sourceRecordId'},previous+'.sourceRecordId'),
    ]},eq(or(previous),null))
}

// The test is deliberately conservative. Noncanonical values (for example a
// legacy catalog URL in readingSources) just take the regular projection path.
// updatedAt alone cannot detect query updates, provider changes or deletes.
const sameTracking = [
    eq('$old.media.id',{$toString:'$mediaIdentityId'}),
    eq(or('$catalogEntityId','$mediaIdentityId'),'$mediaIdentityId'),
    eq('$old.status',or('$status','planning')),
    eq('$old.rating',natural('$rating')),
    same('$old.progressVolumes',natural('$progressVolumes')),
    eq('$old.progressTotal',natural(or('$progressTotal','$totalEpisodes'))),
    eq('$old.progressUnit',or('$progressUnit',unit)),
    same('$old.completedChapter','$companion.completedChapter'),
    same('$old.resumeChapter','$companion.resumeChapter'),
    same('$old.gamePart','$companion.gamePart'),
    sameVersion('playedVersion','lastPlayedVersion'),
    sameVersion('savedVersion','lastSavedVersion'),
    sameVersion('installedVersion','installedVersion'),
    eq('$old.following',or('$companion.following',false)),
    same('$old.monitoring','$companion.monitoring'),
    eq(or('$old.legacy',false),{$and:[eq(or('$catalogEntityId'),null),{$ne:[or('$companionPrivate'),true]}]}),
    eq('$old.readingSources',or('$companion.readingSources',[])),
    eq('$old.visibility',choose('$companionPrivate','private','public')),
    eq('$old.notes',choose(eq('$notes',''),null,or('$notes'))),
    eq('$old.personalTags',or('$personalTags',[])),
]

const kind = or('$work.kind','GAME')
const publicGame = {$and:[eq(or('$work.provisionalOwner'),null),{$in:[kind,gameKinds]}]}
const sameMedia = [
    eq('$work._id','$mediaIdentityId'),
    eq(or('$work.mergedInto'),null),
    eq('$old.media.kind',kind),
    eq('$old.media.title',choose(publicGame,gameTitleExpression(),
        choose(eq(or('$work.overrides.title',''),''),'$work.title','$work.overrides.title'))),
    eq('$old.media.provisional',{$ne:[or('$work.provisionalOwner'),null]}),
    eq('$old.media.revision',or('$work.identityRevision',0)),
    same('$old.media.workState',choose(publicGame,gameWorkStateExpression(),'$work.workState')),
    same('$old.media.metadataSnapshot.attribution','$work.metadataSnapshot.attribution'),
    same('$old.media.metadataSnapshot.revision','$work.metadataSnapshot.revision'),
    eq('$old.media.aliases',or('$work.aliases',[])),
    same('$old.media.developer','$work.developer'),
    eq('$old.media.classifications',or('$work.classifications',[])),
    eq('$old.media.publication',{$mergeObjects:[
        {status:'unknown',seasonBreaks:[],hiatuses:[],officialSources:[]},'$work.publication',
    ]}),
    eq('$old.media.externalRefs',{$concatArrays:['$refs',choose(publicGame,
        {$map:{input:'$providers',as:'p',in:{provider:'$$p.provider',domain:'$$p.domain',externalId:'$$p.externalId'}}},[])]}),
]

const objectId = owner => owner instanceof Types.ObjectId ? owner : new Types.ObjectId(owner)
function pendingPipeline(owner) {
    const user = objectId(owner)
    return [
        {$match:{user}},
        {$lookup:{from:Change.collection.name,as:'old',let:{id:'$_id'},pipeline:[
            {$match:{owner:user,type:'tracking',deleted:false,$expr:eq('$resourceId','$$id')}},
            {$project:{_id:0,value:1}},
        ]}},
        {$lookup:{from:Entity.collection.name,as:'work',localField:'mediaIdentityId',foreignField:'_id'}},
        {$set:{old:{$first:'$old.value'},work:{$first:'$work'}}},
        {$lookup:{from:Reference.collection.name,as:'refs',localField:'mediaIdentityId',foreignField:'mediaId'}},
        {$lookup:{from:Source.collection.name,as:'providers',localField:'mediaIdentityId',foreignField:'entityId'}},
        {$set:{
            refs:{$map:{input:{$sortArray:{input:'$refs',sortBy:{key:1}}},as:'r',
                in:{provider:'$$r.provider',domain:'$$r.domain',externalId:'$$r.externalId'}}},
            providers:{$map:{input:{$sortArray:{input:'$providers',sortBy:{source:1,externalId:1}}},as:'p',
                in:{provider:'$$p.source',domain:{$literal:'GAME'},externalId:'$$p.externalId',
                    title:'$$p.metadata.title',evidence:gameEvidenceProjection('$$p.')}}},
        }},
        {$set:{unchanged:{$and:[
            ...sameTracking,...sameMedia,{$in:[or('$work.provisionalOwner'),[null,user]]},
        ]}}},
        // Numeric resume chapters can supply progress even when the raw
        // list field is blank. Use the same parser as the website and sync.
        {$match:{$expr:{$or:[
            {$not:['$unchanged']},{$ne:['$old.progress',natural('$progress')]},
            {$and:[eq('$progressUnit','chapters'),{$or:['$companion.completedChapter','$companion.resumeChapter']},
                {$or:[eq('$companion.progressOrigin','reader'),{$not:[{$gt:['$progress',0]}]}]}]},
        ]}}},
        {$project:{unchanged:1,prior:'$old.progress',progress:1,progressUnit:1,
            'companion.progressOrigin':1,'companion.completedChapter':1,'companion.resumeChapter':1}},
    ]
}

async function trackingDelta({owner,session}) {
    const user = objectId(owner)
    const candidates = await Item.aggregate(pendingPipeline(user)).session(session)
    const pending = [], positions = []
    for (const item of candidates) {
        if (!item.unchanged) {
            pending.push(item._id)
            continue
        }
        const value = listProgress(item)
        const progress = value >= 0 ? value : null
        if (progress !== item.prior) positions.push({id:item._id,progress})
    }
    const removed = await Change.aggregate([
        {$match:{owner:user,type:'tracking',deleted:false}},
        {$lookup:{from:Item.collection.name,localField:'resourceId',foreignField:'_id',as:'live'}},
        {$match:{'live.user':{$ne:user}}},
        {$project:{_id:0,resourceId:1}},
    ]).session(session)
    return {pending,positions,removed}
}

module.exports = {trackingDelta}
