const mongoose = require('mongoose')
const schema = new mongoose.Schema({
    _id: mongoose.Schema.Types.ObjectId, // One durable job per source, reused after completion.
    state: {type: String, enum: ['pending', 'running', 'done', 'failed'], default: 'pending'},
    attempts: {type: Number, default: 0},
    nextAt: {type: Date, default: Date.now},
    leaseUntil: Date,
    leaseToken: String,
    error: String,
}, {timestamps: true, collection: 'gameRefreshJobs'})
schema.index({state: 1, nextAt: 1, leaseUntil: 1})
module.exports = mongoose.model('GameRefreshJob', schema)
