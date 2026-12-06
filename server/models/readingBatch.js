const {Schema, model} = require('mongoose')
const {ObjectId, Mixed} = Schema.Types

const row = new Schema({
    capture: {type:Mixed, required:true},
    outcome: Mixed,
    choices: Mixed,
    retryAt: Date,
    attempts: Number,
    selectedChoice: String,
}, {_id:false})

const batch = new Schema({
    owner: {type:ObjectId, required:true},
    key: {type:String, required:true},
    digest: {type:String, required:true},
    allowProviders: {type:Boolean, required:true},
    rows: {type:[row], required:true},
    lease: {token:String, until:Date},
}, {timestamps:true, collection:'companionReadingBatches'})

batch.index({owner:1, key:1}, {unique:true})

module.exports = model('CompanionReadingBatch', batch)
