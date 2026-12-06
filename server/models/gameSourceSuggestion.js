const mongoose = require('mongoose')
const schema = new mongoose.Schema({
    entityId: {type: mongoose.Schema.Types.ObjectId, required: true},
    user: {type: mongoose.Schema.Types.ObjectId, required: true},
    source: String, externalId: String, url: String,
    state: {type: String, default: 'pending', enum: ['pending', 'accepted', 'rejected']},
}, {timestamps: true, collection: 'gameSourceSuggestions'})
schema.index({entityId: 1, source: 1, externalId: 1, user: 1}, {unique: true})
module.exports = mongoose.model('GameSourceSuggestion', schema)
