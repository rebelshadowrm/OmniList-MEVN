const {Schema, model} = require('mongoose')

const schema = new Schema({
    owner: {type:Schema.Types.ObjectId, required:true},
    trackingId: {type:Schema.Types.ObjectId, required:true, unique:true},
    provisionalId: {type:Schema.Types.ObjectId, required:true},
    title: {type:String, required:true},
    aliases: [String],
    medium: String,
    providers: [String],
    state: {type:String, enum:['pending','reviewed','linked','superseded'], default:'pending'},
    canonicalId: Schema.Types.ObjectId,
    decidedAt: Date,
}, {timestamps:true, collection:'readingMaintainerReviews'})

schema.index({state:1, _id:1})

module.exports = model('ReadingMaintainerReview', schema)
