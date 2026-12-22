require('dotenv').config()
const database = require('../database')
const {runRefreshJob} = require('../services/gameRefresh')
const {Source, Entity, Job, materializeSource} = require('../services/gameCatalog')
let stopped = false
process.on('SIGINT', () => { stopped = true })
process.on('SIGTERM', () => { stopped = true })
async function main() {
    await database.connect()
    await Promise.all([Source.init(), Entity.init(), Job.init()])
    // Recover any reservation left by an interrupted import before serving jobs.
    for await (const source of Source.find().cursor()) {
        if (!await Entity.exists({_id: source.entityId})) await materializeSource({source: source.source, externalId: source.externalId, url: source.url, relation: source.relation}, null, source.linkedBy)
    }
    do {
        const worked = await runRefreshJob()
        if (process.argv.includes('--once')) break
        if (!worked) await new Promise(resolve => setTimeout(resolve, 1000))
    } while (!stopped)
    await database.disconnect()
}
main().catch(async error => { console.error(error.message); await database.disconnect(); process.exitCode = 1 })
