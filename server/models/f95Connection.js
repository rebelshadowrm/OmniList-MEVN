const mongoose = require('mongoose')

// A private preference for Desktop discovery, never an OmniList login method.
// Keep a revision after disconnect so an old device cannot restore a link.
const schema = new mongoose.Schema({
    _id: {type:mongoose.Schema.Types.ObjectId, required:true, ref:'User'},
    revision: {type:Number, required:true, min:1},
    memberId: {type:String, match:/^[1-9][0-9]{0,15}$/},
    linkedAt: Date,
    checkedAt: Date,
}, {collection:'f95Connections', versionKey:false})

module.exports = mongoose.model('F95Connection',schema)
