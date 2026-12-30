const mongoose = require('mongoose')
const schema = new mongoose.Schema({
    entityId: {type: mongoose.Schema.Types.ObjectId, required: true, index: true},
    source: {type: String, required: true, enum: ['VNDB', 'F95', 'STEAM', 'IGDB', 'ITCHIO']},
    externalId: {type: String, required: true},
    url: {type: String, required: true},
    relation: String,
    linkedBy: mongoose.Schema.Types.ObjectId,
    linkedAt: {type: Date, default: Date.now},
    metadata: {type: mongoose.Schema.Types.Mixed, default: {}},
    // Names belong to this listing, even when it is moved to another work.
    previousTitles: {type: [{type:String,trim:true,maxlength:500}], default:undefined},
    imageSource: {type:String,select:false},
    artworkRetryAt: {type:Date,select:false},
    fetchedVia: String,
    schemaVersion: Number,
    changeToken: String,
    lastAttemptAt: Date,
    lastSuccessAt: Date,
    freshUntil: Date,
    upstreamCachedAt: Date,
    error: {code: String, message: String, at: Date},
}, {timestamps: true, collection: 'entitySources'})
schema.index({source: 1, externalId: 1}, {unique: true})
module.exports = mongoose.model('EntitySource', schema)
