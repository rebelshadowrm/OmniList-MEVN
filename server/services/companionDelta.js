// Only return candidates for the normal companion reconciler. Querying a page
// must not transfer every list item, saved projection and catalog snapshot to
// the web process. All reads use the same owner-fenced transaction.
const {Types} = require('mongoose')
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
    eq('$old.progress',natural('$progress')),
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
        {$lookup:{from:Reference.collection.name,as:'refs',localField:'mediaIdentityId',foreignField:'mediaId',pipeline:[
            {$sort:{key:1}},{$project:{_id:0,provider:'$provider',domain:'$domain',externalId:'$externalId'}},
        ]}},
        {$lookup:{from:Source.collection.name,as:'providers',localField:'mediaIdentityId',foreignField:'entityId',pipeline:[
            {$sort:{source:1,externalId:1}},{$project:{_id:0,provider:'$source',domain:{$literal:'GAME'},externalId:'$externalId',title:'$metadata.title',evidence:gameEvidenceProjection()}},
        ]}},
        {$match:{$expr:{$not:[{$and:[
            ...sameTracking,...sameMedia,{$in:[or('$work.provisionalOwner'),[null,user]]},
        ]}]}}},
        {$project:{_id:1}},
    ]
}

async function trackingDelta({owner,session}) {
    const user = objectId(owner)
    const pending = await Item.aggregate(pendingPipeline(user)).session(session)
    const removed = await Change.aggregate([
        {$match:{owner:user,type:'tracking',deleted:false}},
        {$lookup:{from:Item.collection.name,localField:'resourceId',foreignField:'_id',as:'live'}},
        {$match:{'live.user':{$ne:user}}},
        {$project:{_id:0,resourceId:1}},
    ]).session(session)
    return {pending:pending.map(item=>item._id),removed}
}

module.exports = {trackingDelta}
