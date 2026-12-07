const express = require('express')
const path = require('node:path')
const mongoose = require('mongoose')
const bodyParser = require('body-parser')
const cors = require('cors')
const cookieParser = require('cookie-parser')
const database = require('./database')
const companion = require('./services/companionReadiness')
const dotenv = require("dotenv")
dotenv.config()

const app = express()

const personal = process.env.OMNILIST_ENV === 'personal'
const personalOrigins = new Set([
    'http://127.0.0.1:5100', 'http://localhost:5100',
    process.env.OMNILIST_SITE_ORIGIN,
    ...(process.env.OMNILIST_COMPANION_ORIGINS ?? '').split(',').map(origin => origin.trim()).filter(Boolean),
].filter(Boolean))
if (personal) app.use((req, res, next) => {
    const origin = req.headers.origin
    if (origin && !personalOrigins.has(origin)) return res.status(403).json({code: 'forbidden', message: 'Origin is not allowed'})
    next()
})
app.use(cors(personal ? {origin: (origin, callback) => callback(null, personalOrigins.has(origin)), credentials: true} : undefined))
app.get('/api/companion/v1/capabilities', (req, res) => {
    const available = companion.available()
    const savedWork = require('./services/savedWorkCapabilities').describe(available)
    res.set('Cache-Control', 'no-store').json({
        apiRevision: 'companion-v1', available, deviceLink: available, linkHandoff: available, legacyTrackingWrites: false,
        ...(savedWork && {savedWork}),
    })
})
app.use('/api/discovery', require('./routes/api/discovery'))
// File content has a dedicated bounded parser; ordinary endpoints keep their limit.
app.use('/api/list-transfer', require('./routes/api/listTransfer'))
app.use('/api/companion/v1/reading-batches', companion.requireReady, require('./routes/api/readingBatches'))
app.use('/api/companion/v1/game-refresh-batches', companion.requireReady, require('./routes/api/companionGameRefresh'))
app.use('/api/companion/v1', companion.requireReady, require('./routes/api/companion'))
app.use('/api/companion/catalog', companion.requireReady, require('./routes/api/catalogResolve'))
app.use('/api/companion/link', companion.requireReady, require('./routes/api/companionLink'))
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
// The personal launcher supplies its own Nuxt UI. Hosted Vite still serves the device consent page.
if (process.env.NODE_ENV !== 'dev' && !(personal && process.env.OMNILIST_SITE_ORIGIN)) {
    const site = personal && process.env.OMNILIST_SITE_DIR ? process.env.OMNILIST_SITE_DIR : path.join(__dirname, 'public')

    // Static folder
    app.use(express.static(site))

    // Handle SPA
    app.get(/.*/, (req, res) => res.sendFile('index.html', {root: site}))
}

const port = process.env.PORT || 5000

async function start() {
    try {
        const connection = await database.connect({allowPersonal: true})
        const models = [
            require('./models/catalogEntity'), require('./models/entitySource'), require('./models/mediaListItem'),
            require('./models/gameRefreshJob'), require('./models/gameSourceSuggestion'),
            require('./models/user/user'), require('./models/tokens'), require('./models/passwordResetToken'),
            ...Object.values(require('./models/discovery')),
        ]
        if (personal) await Promise.all(Object.values(mongoose.models).map(model => model.createIndexes()))
        else await Promise.all(models.map(model => model.init()))
        await companion.initialize(connection)

        const server = app.listen(port, process.env.HOST, () => console.log(`Server started on port ${port}`))

        async function shutdown(signal) {
            console.log(`${signal} received. Closing server...`)
            server.close(async () => {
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
