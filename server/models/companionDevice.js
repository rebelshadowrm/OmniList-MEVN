const mongoose = require('mongoose')

const schema = new mongoose.Schema({
    clientId: {type: String, required: true, enum: ['omnilist-browser', 'omnilist-desktop']},
    gameRefreshFence: {type:Number,select:false},
    desktopInventory: {type:mongoose.Schema.Types.Mixed,select:false},
    owner: mongoose.Schema.Types.ObjectId,
    sessionVersion: Number,
    state: {type: String, required: true, enum: ['pending', 'approved', 'denied', 'active', 'revoked']},
    userCodeHash: String,
    deviceCodeHash: String,
    refreshHash: String,
    expiresAt: {type: Date, required: true, expires: 0},
    connectedAt: Date,
    nextPoll: Date,
    interval: Number,
    resumeWriteFence: {type: Number, select: false},
}, {timestamps: true, collection: 'companionDevices'})
for (const field of ['userCodeHash', 'deviceCodeHash', 'refreshHash']) schema.index({[field]: 1}, {unique: true, sparse: true})
schema.index({owner: 1, state: 1, connectedAt: -1})

module.exports = mongoose.model('CompanionDevice', schema)
