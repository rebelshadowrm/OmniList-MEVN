const {Schema, model} = require('mongoose')
const id = Schema.Types.ObjectId
const source = new Schema({
    sourceRecordId:id,
    provider:String,
    runId:id,
    lastGood:Schema.Types.Mixed,
}, {_id:false})
const row = new Schema({gameId:id, state:String, sources:[source]}, {_id:false})
const batch = new Schema({
    owner:{type:id,required:true},
    key:{type:String,required:true},
    digest:{type:String,required:true},
    rows:[row],
    expiresAt:{type:Date,required:true},
}, {collection:'companionGameRefreshBatches'})
batch.index({owner:1,key:1},{unique:true})
batch.index({expiresAt:1},{expireAfterSeconds:0})

module.exports = model('CompanionGameRefreshBatch',batch)
