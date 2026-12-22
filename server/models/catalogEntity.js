const mongoose = require('mongoose')
const schema = new mongoose.Schema({
    kind: {type: String, enum: ['GAME', 'VN', 'AVN', 'ANIME', 'MANGA', 'MANHWA', 'MANHUA', 'WEBCOMIC', 'MOVIE', 'TV', 'BOOK'], default: 'GAME'},
    classifications: [{type: String, enum: ['VN', 'AVN']}],
    adult: {type: String, enum: ['unknown', 'adult', 'non-adult'], default: 'unknown'},
    title: {type: String, required: true, maxlength: 500},
    developer: {type: String, maxlength: 160},
    overrides: {title: String, description: String},
    mergedInto: {type: mongoose.Schema.Types.ObjectId, ref: 'CatalogEntity'},
    provisionalOwner: mongoose.Schema.Types.ObjectId,
    localKey: String,
    legacyListItemId: mongoose.Schema.Types.ObjectId,
    aliases: [{_id: false, title: String, language: String}],
    titleKeys: [String],
    identityRevision: Number,
    metadataSnapshot: {
        attribution: {type: String, maxlength: 300},
        revision: {type: String, maxlength: 80},
    },
    workState: {type: String, enum: ['identified', 'details-under-review']},
    workIntakeKey: {type:String, select:false},
    workWriteFence: {type:Number, select:false},
    snapshot: mongoose.Schema.Types.Mixed,
    publication: mongoose.Schema.Types.Mixed,
}, {timestamps: true, collection: 'catalogEntities'})
schema.index({classifications: 1, updatedAt: -1})
schema.index({provisionalOwner: 1, localKey: 1}, {unique: true, partialFilterExpression: {localKey: {$type: 'string'}}})
schema.index({provisionalOwner: 1, kind: 1, titleKeys: 1})
schema.index({workIntakeKey:1}, {unique:true, partialFilterExpression:{workIntakeKey:{$type:'string'}}})
schema.index({workState:1, _id:1})
schema.index({mergedInto:1}, {sparse:true})
module.exports = mongoose.model('CatalogEntity', schema)
