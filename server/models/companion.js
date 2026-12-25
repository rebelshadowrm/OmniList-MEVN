const {Schema, model} = require('mongoose')
const {ObjectId, Mixed} = Schema.Types

const references = new Schema({
    owner: {type: ObjectId, default: null},
    key: {type: String, required: true},
    provider: String,
    domain: String,
    externalId: String,
    mediaId: {type: ObjectId, required: true, index: true},
}, {collection: 'companionCatalogReferences'})
references.index({owner: 1, key: 1}, {unique: true})

const account = new Schema({
    _id:ObjectId, sequence:Number, fence:Number,
    gameFilters:{type:[Mixed],default:undefined,select:false},
    gameFilterRevision:{type:Number,select:false},
}, {collection: 'companionAccounts'})
const change = new Schema({
    owner: ObjectId,
    type: String,
    resourceId: ObjectId,
    sequence: Number,
    deleted: Boolean,
    value: Mixed,
}, {collection: process.env.OMNILIST_UNIFIED_LIBRARY === '1' ? 'unifiedCompanionChanges' : 'companionChanges'})
change.index({owner: 1, type: 1, resourceId: 1}, {unique: true})
change.index({owner: 1, sequence: 1}, {unique: true})

const receipt = new Schema({owner: ObjectId, key: String, digest: String, response: Mixed,
    gameEnrichments: {type:[Mixed],default:undefined,select:false},
    retiredGames: {type:[Mixed],default:undefined,select:false}}, {collection: 'companionReceipts'})
receipt.index({owner: 1, key: 1}, {unique: true})

const collection = new Schema({
    owner: {type: ObjectId, index: true},
    name: String,
    mediaIds: [ObjectId],
}, {collection: 'companionCollections'})

const readingEnrichment = new Schema({
    input: {title: String, aliases: {type: [String], default: undefined}, kind: String, provenance: String},
    state: String,
    target: ObjectId,
    identityRevision: Number,
    choices: {type: [{_id:false, target:ObjectId, identityRevision:Number}], default:undefined},
    stagedAt: Date,
    reviewVersion: String,
    rejected: {type: [String], default: undefined},
}, {_id:false})

const readingRecovery = new Schema({
    owner: ObjectId,
    sourceKey: String,
    trackingId: ObjectId,
    // Older rows predate this fence and inherit the owner's tracking binding.
    mediaId: ObjectId,
    sourceRevision: Number,
    importTrackingRevision: Number,
    splitSource: Boolean,
    capture: Mixed,
    resolution: String,
    reviewBatchId: ObjectId,
    enrichment: {type: readingEnrichment, default: undefined},
    retained: {type: Mixed, default: undefined},
// An explicitly empty progress object is meaningful on a chapterless capture.
}, {collection:'companionReadingRecovery',minimize:false})
readingRecovery.index({owner: 1, sourceKey: 1}, {unique:true})
readingRecovery.index({owner: 1, trackingId: 1})

// Exact, user-supplied return links that have no supported reader adapter.
// Never use them as catalog identities or fetch them from the server.
const privateReading = new Schema({
    owner:{type:ObjectId,required:true},
    digest:{type:String,required:true},
    entry:{type:Mixed,required:true},
    revision:{type:Number,required:true},
    capturedAt:{type:Date,required:true},
}, {collection:'companionPrivateReading'})
privateReading.index({owner:1,digest:1},{unique:true})
privateReading.index({owner:1,_id:1})

const personalDecision = new Schema({
    owner:{type:ObjectId,required:true},
    key:{type:String,required:true},
    record:{type:Mixed,required:true},
    state:{type:String,enum:['approved','deferred'],required:true},
    target:Mixed,
    revision:{type:Number,required:true},
}, {collection:'companionPersonalDecisions'})
personalDecision.index({owner:1,key:1},{unique:true})
personalDecision.index({owner:1,_id:1})

const readingObservation = new Schema({
    owner: {type:ObjectId, required:true},
    sourceKey: {type:String, required:true},
    eventKey: {type:String, required:true},
    resumeUrl: {type:String, required:true},
    resumeChapter: String,
    observedAt: {type:Date, required:true},
}, {collection:'companionReadingObservations'})
readingObservation.index({owner:1, sourceKey:1, eventKey:1}, {unique:true})
readingObservation.index({owner:1, sourceKey:1, _id:1})

const gameHistory = new Schema({
    owner:{type:ObjectId, required:true},
    trackingId:{type:ObjectId, required:true},
    eventKey:{type:String, required:true},
    event:{type:Mixed, required:true},
}, {collection:'companionGameHistory'})
gameHistory.index({owner:1, trackingId:1, eventKey:1}, {unique:true})
gameHistory.index({owner:1, trackingId:1, _id:1})

const gameSourceClaim = new Schema({
    owner:{type:ObjectId, required:true},
    trackingId:{type:ObjectId, required:true},
    key:{type:String, required:true},
    provider:{type:String, required:true},
    domain:{type:String, required:true},
    externalId:{type:String, required:true},
}, {collection:'companionGameSourceClaims'})
gameSourceClaim.index({owner:1,trackingId:1,key:1},{unique:true})
gameSourceClaim.index({owner:1,trackingId:1,_id:1})

module.exports = {
    Reference: model('CompanionReference', references),
    ReadingObservation: model('CompanionReadingObservation', readingObservation),
    GameHistory: model('CompanionGameHistory', gameHistory),
    GameSourceClaim: model('CompanionGameSourceClaim', gameSourceClaim),
    Account: model('CompanionAccount', account),
    Change: model('CompanionChange', change),
    Receipt: model('CompanionReceipt', receipt),
    Collection: model('CompanionCollection', collection),
    ReadingRecovery: model('CompanionReadingRecovery',readingRecovery),
    PrivateReading: model('CompanionPrivateReading',privateReading),
    PersonalDecision: model('CompanionPersonalDecision',personalDecision),
}
