const mongoose = require('mongoose')
// Private observations point at the shared catalog; they are not another media catalog.
const recordSchema = new mongoose.Schema({
    user: {type: mongoose.Schema.Types.ObjectId, required: true},
    key: {type: String, required: true},
    title: String,
    origin: {type: String, enum: ['browser']},
    kind: {type: String, enum: ['discovered', 'installed']},
    state: {type: String, enum: ['discovered', 'watchlist', 'installed', 'ignored']},
    entityId: mongoose.Schema.Types.ObjectId,
    provider: {type: String, enum: ['F95', 'ITCHIO']},
    providerId: String,
    threadId: String,
    path: String,
    reviewedAt: Date,
    ownership: {type: String, enum: ['unknown', 'owned', 'not_owned']},
    installation: {type: String, enum: ['unknown', 'installed', 'not_installed']},
    decision: {type: String, enum: ['unresolved', 'source', 'manual', 'rejected'], default: 'unresolved'},
    rejectedEntities: {type: [String], default: []},
    personal: mongoose.Schema.Types.Mixed,
    archiveAt: {type:Date,select:false},
    archiveAttempts: {type:Number,select:false},
    card: {type: mongoose.Schema.Types.Mixed, select: false},
    provenance: {type: [mongoose.Schema.Types.Mixed], default: []},
    revision: {type: Number, default: 0},
}, {timestamps: true, collection: 'discoveryObservations'})
recordSchema.index({archiveAt:1},{sparse:true})
recordSchema.index({user: 1, key: 1}, {unique: true})
recordSchema.index({user:1,provider:1,kind:1,_id:1})
const draftSchema = new mongoose.Schema({
    user: {type: mongoose.Schema.Types.ObjectId, required: true},
    digest: String,
    rows: [mongoose.Schema.Types.Mixed],
    applied: {type: [Number], default: []},
    applyingAt: Date,
}, {timestamps: true, collection: 'discoveryImports'})
draftSchema.index({user: 1, digest: 1}, {unique: true})
module.exports = {
    Observation: mongoose.model('DiscoveryObservation', recordSchema),
    Import: mongoose.model('DiscoveryImport', draftSchema),
}
