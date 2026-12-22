// A partial cutover must never look like a set of user deletions to companion sync.
async function verifyLibrary(db) {
    const target = require('../models/mediaListItem').collection.name
    if (target === 'listItems' && process.env.NODE_ENV !== 'production') return
    const migration = await db.collection('omnilistMigrations').findOne({_id: 'unified-library-v1'})
    if (target === 'listItems') {
        if (migration || await db.collection('companionTrackingItems').findOne({}, {projection: {_id: 1}})) {
            throw new Error('Complete the library cutover before starting this release')
        }
        return
    }
    const changes = require('../models/companion').Change.collection.name
    if (migration?.collection !== target || migration?.changes !== changes || migration?.verified !== true ||
        !await db.collection(target).findOne({}, {projection: {_id: 1}}) ||
        !await db.collection(changes).findOne({}, {projection: {_id: 1}})) {
        throw new Error('The combined library has not been verified')
    }
}

module.exports = {verifyLibrary}
