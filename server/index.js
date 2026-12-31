const express = require('express')
const bodyParser = require('body-parser')
const cors = require('cors')
const cookieParser = require('cookie-parser')
const database = require('./database')
const companion = require('./services/companionReadiness')
const dotenv = require("dotenv")
dotenv.config()

const app = express()

app.use(cors())
// Keep credential exchanges, event streams, backup files and artwork out
// of compression. Catalog JSON and static bundles are highly repetitive.
const compression = require('compression')
app.use(compression({level:4, threshold:2048, filter(req,res) {
    return req.method === 'GET' && /^\/(?:assets\/|api\/(?:catalog|profile|media-list)\/)/.test(req.originalUrl) &&
        compression.filter(req,res)
}}))
app.get('/api/companion/v1/capabilities', (req, res) => {
    const available = companion.available()
    const savedWork = require('./services/savedWorkCapabilities').describe(available)
    res.set('Cache-Control', 'no-store').json({
        apiRevision: 'companion-v1', available, deviceLink: available, linkHandoff: available, legacyTrackingWrites: false,
        ...(available && {f95Browser: {revision: 1}}),
        ...(savedWork && {savedWork}),
    })
})
app.use('/api/discovery', require('./routes/api/discovery'))
// File content has a dedicated bounded parser; ordinary endpoints keep their limit.
app.use('/api/list-transfer', companion.requireReady, require('./routes/api/listTransfer'))
app.use('/api/library-backup', companion.requireReady, require('./routes/api/libraryBackup'))
app.use('/api/companion/v1/reading-batches', companion.requireReady, require('./routes/api/readingBatches'))
app.use('/api/companion/v1/game-refresh-batches', companion.requireReady, require('./routes/api/companionGameRefresh'))
app.use('/api/companion/v1', companion.requireReady, require('./routes/api/companion'))
app.use('/api/companion/catalog', companion.requireReady, require('./routes/api/catalogResolve'))
app.use('/api/companion/link', companion.requireReady, require('./routes/api/companionLink'))
app.get('/f95-connect', (req, res) => {
    res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer',
        'Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"})
    res.sendFile('f95-connect.html', {root:__dirname})
})
app.use('/api/admin/reading-review', companion.requireReady, require('./routes/api/readingMaintainerReview'))
app.use('/api/admin/work-review', require('./routes/api/savedWorkReview'))
app.use('/api/work-tracking', require('./routes/api/workTracking'))

// Middleware
app.use(bodyParser.json())
app.use(bodyParser.urlencoded({
    extended: false
}))
app.use(cookieParser())

const news = require('./routes/api/news')
const auth = require('./routes/api/auth')
const login = require('./routes/api/login')
const register = require('./routes/api/register')
const user = require('./routes/api/user')
const refresh = require('./routes/api/refresh')
const logout = require('./routes/api/logout')
const reviews = require('./routes/api/reviews')
const discussions = require('./routes/api/discussions')
const mediaList = require('./routes/api/mediaList')
const tmdb = require('./routes/api/tmdb')
const catalog = require('./routes/api/catalog')
const {router: games} = require('./routes/api/games')
const gameLibrary = require('./routes/api/gameLibrary')

app.use('/api/news', news)
app.use('/api/auth', auth)
app.use('/api/media-list', mediaList)
app.use('/api/anime', mediaList)
app.use('/api/tmdb', tmdb)
app.use('/api/catalog/import-data', express.static(__dirname + '/catalog-data/', {fallthrough: false}))
app.use('/api/credits', require('./routes/api/credits'))
app.use('/api/catalog', games)
app.use('/api/catalog', catalog)
app.use('/api/library', gameLibrary)
app.use('/api/discussions', discussions)
app.use('/api/reviews', reviews)
app.use('/api/login', login)
app.use('/api/register', register)
app.use('/api/user', user)
app.use('/api/profile', require('./routes/api/profile'))
app.use('/api/refresh', refresh)
app.use('/api/logout', logout)


// Handle production
if (process.env.NODE_ENV !== 'dev') {

    // Static folder
    app.use('/assets', express.static(__dirname + '/public/assets/', {immutable:true,maxAge:'1y'}))
    app.use(express.static(__dirname + '/public/'))

    // Handle SPA
    app.get(/.*/, (req, res) => res.sendFile(__dirname + '/public/index.html'))
}

const port = process.env.PORT || 5000

async function start() {
    try {
        const connection = await database.connect()
        await require('./services/libraryReadiness').verifyLibrary(connection.db)
        const models = [
            require('./models/catalogEntity'), require('./models/entitySource'), require('./models/mediaListItem'),
            require('./models/gameRefreshJob'), require('./models/gameSourceSuggestion'),
            require('./models/user/user'), require('./models/tokens'), require('./models/passwordResetToken'),
            ...Object.values(require('./models/discovery')),
            ...Object.values(require('./models/pageArchive')),
        ]
        await Promise.all(models.map(model => model.init()))
        await companion.initialize(connection)
        const stopArchive = companion.available() && process.env.OMNILIST_SAVED_WORK_V1_ENABLED === '1'
            ? require('./services/pageArchive').startRepair() : null
        const stopReading = companion.available() && require('./services/savedWorkCapabilities').describe(true)
            ? require('./services/readingLookupQueue').start() : null
        const stopRefresh = companion.available() && process.env.OMNILIST_COMPANION_GAME_REFRESH_ENABLED === '1'
            ? require('./services/gameRefresh').startRefreshWorker() : null

        const server = app.listen(port, process.env.HOST, () => console.log(`Server started on port ${port}`))

        async function shutdown(signal) {
            console.log(`${signal} received. Closing server...`)
            const draining = Promise.all([stopRefresh?.(),stopArchive?.(),stopReading?.()])
            server.close(async () => {
                await draining
                await database.disconnect()
                process.exit(0)
            })
        }

        process.once('SIGINT', shutdown)
        process.once('SIGTERM', shutdown)
    } catch (err) {
        console.error('Server startup failed:', err.message)
        process.exit(1)
    }
}

if (require.main === module) start()
module.exports = app
