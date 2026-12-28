const mongoose = require('mongoose')

// Public first-post search hints keyed by thread, including threads being
// researched before a game exists. Never an account binding or proof of identity.
const schema = new mongoose.Schema({
    _id:String,
    profiles:[String],
    observedAt:Date,
}, {collection:'f95Credits',versionKey:false})
schema.index({profiles:1})
module.exports = mongoose.model('F95Credit',schema)
