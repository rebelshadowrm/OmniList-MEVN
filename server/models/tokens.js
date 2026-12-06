const mongoose = require('mongoose')

const tokenSchema = new mongoose.Schema({
    refreshToken: {
        type: String,
    },
    refreshTokenHash: {type: String, index: true},
    createdAt: {
        type: Date,
        immutable: true,
        default: () => Date.now(),
    },
    expiresAt: {type: Date, expires: 0},
}, {
    collection: 'tokens'
})
tokenSchema.index({refreshToken: 1})

module.exports = mongoose.model('TokenModel', tokenSchema)
