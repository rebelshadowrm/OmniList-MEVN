// Load only in a disposable Website process. No request can fall through to a live provider.
const {openReplay} = require('./readingConnectorTape.cjs')

const database = new URL(process.env.MONGODB_URI)
if (process.env.HOST !== '127.0.0.1' || database.protocol !== 'mongodb:' || database.hostname !== '127.0.0.1' ||
    !database.port || database.port === '27183' || database.username || database.password || database.hash ||
    [...database.searchParams].some(([key,value]) => key !== 'replicaSet' || !/^[A-Za-z0-9_-]+$/.test(value)) ||
    !/^\/omnilist_[a-z0-9_]*disposable[a-z0-9_]*$/i.test(database.pathname)) {
    throw new Error('Replay requires a disposable loopback Website and database.')
}
const ready = openReplay(process.env.OMNILIST_READING_CONNECTOR_TAPE,process.env.OMNILIST_READING_CONNECTOR_TAPE_SHA256)
    .catch(error => {
        console.error('Connector replay could not start:',error.message)
        process.exit(1)
    })
global.fetch = async (...args) => (await ready)(...args)
