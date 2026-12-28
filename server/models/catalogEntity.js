const mongoose = require('mongoose')
const schema = new mongoose.Schema({
    kind: {type: String, enum: ['GAME', 'VN', 'AVN', 'ANIME', 'MANGA', 'MANHWA', 'MANHUA', 'WEBCOMIC', 'MOVIE', 'TV', 'BOOK'], default: 'GAME'},
    classifications: [{type: String, enum: ['VN', 'AVN']}],
    adult: {type: String, enum: ['unknown', 'adult', 'non-adult'], default: 'unknown'},
    title: {type: String, required: true, maxlength: 500},
    developer: {type: String, maxlength: 160},
    gameEngine: {type:String, maxlength:40},
    // Candidate names are only for the maintainer's review. Ordinary game
    // and profile responses expose verified metadata, never search results.
    vndbLookup: {type:new mongoose.Schema({
        state:{type:String,enum:['queued','waiting','review','no-match','incomplete','verified','skipped']},
        nextAt:Date, attempts:Number,
        candidates:[{_id:false,externalId:String,title:String,developer:String}],
    },{_id:false}),select:false},
    overrides: {title: String, description: String},
    mergedInto: {type: mongoose.Schema.Types.ObjectId, ref: 'CatalogEntity'},
    provisionalOwner: mongoose.Schema.Types.ObjectId,
    localKey: String,
    legacyListItemId: mongoose.Schema.Types.ObjectId,
    aliases: [{_id: false, title: String, language: String}],
    titleKeys: [String],
    installEvidence: {type:[new mongoose.Schema({
        contributor:String, slot:String, thread:String, trusted:Boolean,
        title:String, developer:String, steamId:String,
    },{_id:false})],select:false,default:undefined},
    identityRevision: Number,
    metadataSnapshot: {
        attribution: {type: String, maxlength: 300},
        revision: {type: String, maxlength: 80},
    },
    workState: {type: String, enum: ['identified', 'details-under-review']},
    // Generated while the page needed information. Editorial text alone
    // does not replace the cover. Verified provider art takes precedence.
    // Keep the source separate from verified provider data and personal art.
    packageCover: {type:String,select:false},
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
