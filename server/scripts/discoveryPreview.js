// Isolated local acceptance harness. Never loads .env or connects to the application DB.
// node server/scripts/discoveryPreview.js [--verify saved-export.json]
const fs = require('node:fs')
const crypto = require('node:crypto')
const mongoose = require('mongoose')
const express = require('express')
const jwt = require('jsonwebtoken')
const {MongoMemoryServer} = require('mongodb-memory-server-core')
const {Observation, Import} = require('../models/discovery')
const {Entity, Source, Job} = require('../services/gameCatalog')
const Item = require('../models/mediaListItem')
const User = require('../models/user/user')
const discovery = require('../services/discovery')
process.env.ACCESS_TOKEN_SECRET = crypto.randomBytes(32).toString('hex')
process.env.F95_PROVIDER = 'disabled'
async function main() {
    const mongo = await MongoMemoryServer.create()
    await mongoose.connect(mongo.getUri())
    await Promise.all([Observation, Import, Entity, Source, Job, Item, User].map(m => m.init()))
    const user = {_id: new mongoose.Types.ObjectId(), userName: 'discovery-local-test', role: 'USER', userProfile: {}, userPreferences: {}}
    if (process.argv[2] === '--verify') {
        try {
            const content = fs.readFileSync(process.argv[3], 'utf8')
            const before = {observations: await Observation.countDocuments(), catalog: await Entity.countDocuments(), library: await Item.countDocuments()}
            const draft = await discovery.preview(user._id, content)
            await discovery.apply(user._id, draft.id)
            const first = await discovery.list(user._id)
            await discovery.apply(user._id, draft.id)
            const repeated = await discovery.list(user._id)
            const evidence = {input: process.argv[3], sha256: crypto.createHash('sha256').update(content).digest('hex'), before, preview: draft.counts,
                after: {observations: first.length, unresolved: first.filter(r => !r.entityId).length, catalog: await Entity.countDocuments(), library: await Item.countDocuments(), evidence: first.reduce((n, r) => n + r.provenance.length, 0)},
                repeated: {observations: repeated.length, evidence: repeated.reduce((n, r) => n + r.provenance.length, 0)}}
            console.log(JSON.stringify(evidence, null, 2))
        } finally { await mongoose.disconnect(); await mongo.stop() }
        return
    }
    await User.collection.insertOne(user)
    const token = jwt.sign({user: {_id: String(user._id)}}, process.env.ACCESS_TOKEN_SECRET)
    const app = express()
    app.get('/api/auth/session', (req, res) => res.json({user, accessToken: token}))
    app.get('/api/user/:id', (req, res) => res.json(user))
    app.use('/api/discovery', require('../routes/api/discovery'))
    app.use(express.json())
    app.use('/api/catalog', require('../routes/api/games').router)
    app.use('/api/library', require('../routes/api/gameLibrary'))
    const server = app.listen(5000, '127.0.0.1', () => console.log('Isolated discovery API on 127.0.0.1:5000. Start Vite and visit /discovery. Data lasts until this harness stops.'))
    async function stop() { server.close(); await mongoose.disconnect(); await mongo.stop(); process.exit(0) }
    process.once('SIGINT', stop); process.once('SIGTERM', stop)
}
main().catch(error => { console.error(error); process.exit(1) })
