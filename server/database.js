const mongoose = require('mongoose')
const dotenv = require("dotenv")
dotenv.config()

mongoose.set('strictQuery', false)

const DEFAULT_DB_HOST = 'omnilist.dwbjx.mongodb.net'
const DEFAULT_DB_NAME = 'omnilist'
const PERSONAL_DB_NAME = 'omnilist_personal'
const PC_DB_NAME = 'omnilist_pc'

function guardedTarget(uri, env = process.env) {
    const pathname = uri.split('?')[0].replace(/^mongodb(?:\+srv)?:\/\/[^/]+/i, '')
    const name = decodeURIComponent(pathname.replace(/^\//, '').replace(/\/$/, ''))
    const personal = env.OMNILIST_ENV === 'personal'
    const pc = env.OMNILIST_PC === '1'
    if (personal ? name !== (pc ? PC_DB_NAME : PERSONAL_DB_NAME) :
        [PERSONAL_DB_NAME, PC_DB_NAME].includes(name.toLowerCase()) || pc) {
        throw new Error('The personal database requires its isolated launcher and configuration')
    }
    if (personal) {
        const url = new URL(uri)
        if (url.protocol !== 'mongodb:' || url.hostname !== '127.0.0.1'
            || url.port !== (pc ? '27218' : '27183')
            || url.searchParams.get('replicaSet') !== (pc ? 'omnilist-pc' : 'omnilist-personal') || !env.OMNILIST_INSTANCE_ID
            || (pc && (!url.password || url.username !== 'omnilist_pc_app' || env.OMNILIST_SITE_ORIGIN !== 'http://127.0.0.1:' + env.PORT))
            || env.NODE_ENV !== 'production' || env.HOST !== '127.0.0.1'
            || !env.ACCESS_TOKEN_SECRET || !env.REFRESH_TOKEN_SECRET || env.ACCESS_TOKEN_SECRET === env.REFRESH_TOKEN_SECRET) {
            throw new Error('Invalid isolated personal environment configuration')
        }
    }
    return {uri, personal}
}

function requiredEnv(name) {
    const value = process.env[name]

    if (!value) {
        throw new Error(`Missing required environment variable: ${name}`)
    }

    return value
}

function connectionString() {
    if (process.env.MONGODB_URI) {
        return process.env.MONGODB_URI
    }

    if (process.env.DB_URI) {
        return process.env.DB_URI
    }

    const username = encodeURIComponent(requiredEnv('DB_USERNAME'))
    const password = encodeURIComponent(requiredEnv('DB_PASSWORD'))
    const host = process.env.DB_HOST ?? DEFAULT_DB_HOST
    const name = process.env.DB_NAME ?? DEFAULT_DB_NAME

    return `mongodb+srv://${username}:${password}@${host}/${name}?retryWrites=true&w=majority`
}

class Database {
    constructor() {
        this.connectionPromise = null
        this.eventsRegistered = false
    }

    registerConnectionEvents() {
        if (this.eventsRegistered) {
            return
        }

        mongoose.connection.on('connected', () => {
            console.log(`MongoDB connected: ${mongoose.connection.name}`)
        })

        mongoose.connection.on('disconnected', () => {
            console.log('MongoDB disconnected')
        })

        mongoose.connection.on('error', (err) => {
            console.error('MongoDB connection error:', err.message)
        })

        this.eventsRegistered = true
    }

    async connect({allowPersonal = false} = {}) {
        if (process.env.OMNILIST_ENV === 'personal' && !allowPersonal) {
            throw new Error('Development scripts cannot access the personal database')
        }
        if (mongoose.connection.readyState === 1) {
            return mongoose.connection
        }

        if (this.connectionPromise) {
            return this.connectionPromise
        }

        this.registerConnectionEvents()

        const target = guardedTarget(connectionString())
        this.connectionPromise = mongoose.connect(target.uri, target.personal ? {autoIndex: false, autoCreate: false} : {})
            .then(async ({connection}) => {
                if (target.personal) {
                    const marker = await connection.db.collection('omnilistEnvironment').findOne({_id: 'environment'})
                    if (marker?.mode !== 'personal' || marker.instance !== process.env.OMNILIST_INSTANCE_ID || marker.version !== 1) {
                        await mongoose.disconnect()
                        throw new Error('Personal database identity check failed')
                    }
                }
                return connection
            })
            .catch((err) => {
                this.connectionPromise = null
                throw err
            })

        return this.connectionPromise
    }

    async disconnect() {
        if (mongoose.connection.readyState === 0) {
            return
        }

        await mongoose.disconnect()
        this.connectionPromise = null
    }
}

module.exports = new Database()
module.exports.guardedTarget = guardedTarget
