const mongoose = require('mongoose')
const schema = new mongoose.Schema({
    refreshTokenHash: {type: String, required: true, unique: true},
    expiresAt: {type: Date, required: true, expires: 0},
}, {timestamps: true, collection: 'companionWebsiteSessions'})
module.exports = mongoose.model('CompanionWebsiteSession', schema)
