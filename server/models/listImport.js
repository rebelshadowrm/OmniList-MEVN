const mongoose = require('mongoose')
const schema = new mongoose.Schema({
    user: {type: mongoose.Schema.Types.ObjectId, required: true},
    format: String,
    warning: String,
    rows: [mongoose.Schema.Types.Mixed],
    state: {type: String, default: 'preview'},
    result: mongoose.Schema.Types.Mixed,
    expiresAt: {type: Date, required: true},
}, {collection: 'listImports'})
schema.index({expiresAt: 1}, {expireAfterSeconds: 0})
module.exports = mongoose.model('ListImport', schema)
