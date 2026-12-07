const mongoose = require('mongoose')
const run = new mongoose.Schema({
    runId: mongoose.Schema.Types.ObjectId,
    outcome: String,
    error: String,
    finishedAt: Date,
    lastGood: mongoose.Schema.Types.Mixed,
}, {_id:false})
const schema = new mongoose.Schema({
    _id: mongoose.Schema.Types.ObjectId, // One durable job per source, reused after completion.
    state: {type: String, enum: ['pending', 'running', 'done', 'failed'], default: 'pending'},
    attempts: {type: Number, default: 0},
    nextAt: {type: Date, default: Date.now},
    leaseUntil: Date,
    leaseToken: String,
    error: String,
    runId: mongoose.Schema.Types.ObjectId,
    retryMode: {type:String, enum:['automatic','explicit']},
    finishedAt: Date,
    recentRuns: {type:[run], default:undefined},
}, {timestamps: true, collection: 'gameRefreshJobs'})
schema.index({state: 1, nextAt: 1, leaseUntil: 1})
module.exports = mongoose.model('GameRefreshJob', schema)
