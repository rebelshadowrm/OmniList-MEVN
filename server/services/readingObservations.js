const {createHash} = require('node:crypto')
const {ReadingObservation} = require('../models/companion')

async function saveObservations(owner, sourceKey, observations, session) {
    if (!observations?.length) return []
    const unique = new Map()
    for (const event of observations) {
        const eventKey = createHash('sha256').update(JSON.stringify(event)).digest('hex')
        unique.set(eventKey, event)
    }
    await ReadingObservation.bulkWrite([...unique].map(([eventKey, event]) => ({updateOne:{
        filter:{owner, sourceKey, eventKey}, update:{$setOnInsert:event}, upsert:true,
    }})), {session})
    return [...unique.keys()]
}

module.exports = {saveObservations}
