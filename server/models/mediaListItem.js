const mongoose = require('mongoose')
const timestamp = require("./plugins/timestamp");

const entityRefSchema = new mongoose.Schema({
    provider: {
        type: String,
        required: false,
        uppercase: true,
    },
    domain: {
        type: String,
        required: false,
        uppercase: true,
    },
    externalId: {
        type: String,
        required: false,
    },
    key: {
        type: String,
        required: false,
        index: true,
    },
}, {
    _id: false,
})

const mediaListItemSchema = new mongoose.Schema({
    catalogEntityId: {type: mongoose.Schema.Types.ObjectId, ref: 'CatalogEntity'},
    mediaIdentityId: {type: mongoose.Schema.Types.ObjectId, ref: 'CatalogEntity', select: false},
    companionPrivate: {type: Boolean, select: false},
    companion: {type: mongoose.Schema.Types.Mixed, select: false},
    privateExactResume: {type: mongoose.Schema.Types.Mixed, select: false},
    progressVolumes: {type: Number, min: 0, select: false},
    notes: {type: String, maxlength: 10000, select: false},
    personalTags: {type: [String], select: false},
    installedVersion: {type: new mongoose.Schema({value: String, sourceRecordId: mongoose.Schema.Types.ObjectId, channel: String, platform: String}, {_id: false}), select: false},
    savedVersion: {type: new mongoose.Schema({value: String, sourceRecordId: mongoose.Schema.Types.ObjectId, channel: String, platform: String}, {_id: false}), select: false},
    playedVersion: {type: new mongoose.Schema({value: String, sourceRecordId: mongoose.Schema.Types.ObjectId, channel: String, platform: String}, {_id: false}), select: false},
    user: {
        type: mongoose.SchemaTypes.ObjectId,
        required: true,
        ref: 'UserModel'
    },
    mediaId: {
        type: Number,
        required: false,
    },
    mediaType: {
        type: String,
        required: true,
        uppercase: true,
        default: () => 'ANIME',
    },
    source: {
        type: String,
        required: true,
        uppercase: true,
        default: () => 'ANILIST',
    },
    sourceId: {
        type: String,
        required: false,
    },
    externalId: {
        type: String,
        required: false,
    },
    animeId: {
        type: Number,
        required: false,
    },
    entityRef: {
        type: entityRefSchema,
        required: false,
        default: undefined,
    },
    title: {
        type: String,
        required: true,
    },
    status: {
        type: String,
        required: true,
        lowercase: true,
        default: () => 'watching'
    },
    progress: {
      type: Number,
      required: true,
      default: () => -1,
    },
    totalEpisodes: {
      type: Number,
      required: true,
      default: () => -1
    },
    progressTotal: {
      type: Number,
      required: true,
      default: () => -1
    },
    progressUnit: {
        type: String,
        required: true,
        lowercase: true,
        default: () => 'episodes'
    },
    rating: {
      type: Number,
      required: true,
      default: () => -1
    },
    image: {
      type: String,
      required: false,
      default: () => ''
    },
    format: {
        type: String,
        required: false,
    },
    genres: [String]


}, {
    collection: process.env.OMNILIST_UNIFIED_LIBRARY === '1' ? 'unifiedListItems' : 'listItems'
})
mediaListItemSchema.plugin(timestamp)
mediaListItemSchema.index({user: 1, catalogEntityId: 1}, {unique: true, partialFilterExpression: {catalogEntityId: {$type: 'objectId'}}})
mediaListItemSchema.index({user: 1, _id: 1})
mediaListItemSchema.index({user:1,mediaIdentityId:1})

module.exports = mongoose.model('MediaListItemModel', mediaListItemSchema)
