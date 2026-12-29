const mongoose = require('mongoose')
const timestamp = require("../plugins/timestamp");
const validator = require('validator').default
const UserPreferences = require('./userPreferences').schema
const UserProfile = require('./userProfile').schema

const userSchema = new mongoose.Schema({
    showAdultGames: {type:Boolean, default:false},
    profilePrivate: {type:Boolean, default:false},
    userName: {
        type: String,
        required: true,
        unique: true,
        lowercase: true,
    },
    userNameChangeCount: {
        type: Number,
        required: true,
        default: () => 0,
    },
    userNameChangedAt: {
        type: Date,
        required: false,
    },
    password: {
        type: String,
        required: true,
        select: false,
    },
    sessionVersion: {type: Number, default: 0},
    firstName: {
        type: String,
        required: false,
    },
    lastName: {
        type: String,
        required: false,
    },
    img: {
        type: String,
        required: false,
    },
    imgAlt: {
        type: String,
        required: false,
    },
    bgImg: {
        type: String,
        required: false,
    },
    dateOfBirth: {
        type: Date,
        required: false,
    },
    email: {
        type: String,
        required: true,
        unique: true,
        lowercase: true,
        validate: {
            validator: (value) => {
                return validator.isEmail(value)
            }
        }
    },
    role: {
        type: String,
        uppercase: true,
        required: true,
        default: () => 'user'
    },
    status: {
        type: String,
        uppercase: true,
        required: true,
        default: () => 'OK'
,    },
    userPreferences: {
        type: UserPreferences,
        required: true,
        ref: 'UserPreferencesModel',
        default: () => ({})
    }
    ,
    userProfile: {
        type: UserProfile,
        required: true,
        ref: 'UserProfileModel',
        default: () => ({})
    }
}, {
    collection: 'users',
    toJSON: {transform(doc, result) { delete result.password; delete result.sessionVersion; return result }}
})
 userSchema.plugin(timestamp)

module.exports = mongoose.model('UserModel', userSchema)
