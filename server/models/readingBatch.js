const {Schema, model} = require('mongoose')
const {ObjectId, Mixed} = Schema.Types

const row = new Schema({
    capture: {type:Mixed, required:true},
    expected: Mixed,
    outcome: Mixed,
    choices: Mixed,
    retryAt: Date,
    attempts: Number,
    lookup: Mixed,
    selectedChoice: String,
    reviewedMediaId: String,
}, {_id:false})

const batch = new Schema({
    owner: {type:ObjectId, required:true},
    key: {type:String, required:true},
    digest: {type:String, required:true},
    allowProviders: {type:Boolean, required:true},
    queueProviders: Boolean,
    lookupAt: Date,
    localPass: Boolean,
    importId: String,
    totalEntries: Number,
    acceptedThrough: Number,
    resultVersion: Number,
    batchNumber: Number,
    totalBatches: Number,
    savedWorkRevision: Number,
    rows: {type:[row], required:true},
    lease: {token:String, until:Date},
}, {timestamps:true, collection:'companionReadingBatches'})

batch.index({owner:1, key:1}, {unique:true})
batch.index({lookupAt:1}, {sparse:true})
batch.index({owner:1,importId:1,batchNumber:1},{unique:true,partialFilterExpression:{importId:{$exists:true}}})
batch.index({owner:1,importId:1,'rows.capture.sourceKey':1},{unique:true,partialFilterExpression:{importId:{$exists:true}}})
batch.index({owner:1,'rows.outcome.ticket':1},{partialFilterExpression:{'rows.outcome.ticket':true}})

const choice = new Schema({
    owner:{type:ObjectId, required:true},
    batchId:{type:ObjectId, required:true},
    sourceKey:{type:String, required:true},
    choiceId:{type:String, required:true},
    selection:{type:Mixed, required:true},
}, {collection:'companionReadingBatchChoices'})
choice.index({owner:1,batchId:1,sourceKey:1,choiceId:1}, {unique:true})

module.exports = model('CompanionReadingBatch', batch)
module.exports.Candidate = model('CompanionReadingBatchChoice', choice)
