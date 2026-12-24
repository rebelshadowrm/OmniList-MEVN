const {Schema,model} = require('mongoose')

// Only connector output is stored here. Private list data stays on the owner row.
const page = new Schema({
    _id:String,mediaId:{type:Schema.Types.ObjectId,required:true,index:true},domain:String,
    reference:{type:Schema.Types.Mixed,required:true},detail:Schema.Types.Mixed,artwork:Schema.Types.Mixed,
    revision:{type:Number,default:0},savedAt:Date,attempts:Number,nextAttempt:Date,leaseUntil:Date,lease:String,
}, {collection:'catalogPages',minimize:false})
page.index({nextAttempt:1,leaseUntil:1})

const artwork = new Schema({
    _id:String,bytes:{type:Buffer,required:true,select:false},mime:String,source:String,
    general:Boolean,storedAt:Date,
    thumbnail: {type:Buffer,select:false},
}, {collection:'catalogArtwork'})
artwork.index({source:1,storedAt:-1})

module.exports = {Page:model('CatalogPage',page),Artwork:model('CatalogArtwork',artwork)}
