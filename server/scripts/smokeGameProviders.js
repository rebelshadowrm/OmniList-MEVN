require('dotenv').config()
const {createVndbProvider} = require('../utils/vndbProvider')
const {createF95Provider} = require('../providers/f95')
async function main() {
    if (process.argv.includes('--vndb')) {
        const result = await createVndbProvider().detail('v17')
        console.log(`VNDB schema OK: ${result.externalId}`)
    }
    const index = process.argv.indexOf('--f95')
    if (index >= 0) {
        const result = await createF95Provider().getThread(process.argv[index + 1])
        console.log(`F95 schema OK via ${result.fetchedVia}; title and version present: ${!!result.metadata.title}, ${!!result.metadata.currentVersion}`)
    }
    if (!process.argv.includes('--vndb') && index < 0) console.log('Use --vndb or --f95 THREAD_ID for a small opt-in live provider check.')
}
main().catch(error => {console.error(error.message); process.exitCode = 1})
