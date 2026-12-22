const {MongoClient} = require('mongodb')
const {entityRefFromPayload} = require('../utils/entityRef')
const {supported, websiteRef} = require('../services/savedWork')

function localTarget(uri) {
    if (typeof uri !== 'string') throw new Error('Set OMNILIST_SAVED_WORK_AUDIT_URI to a disposable loopback replica set.')
    const target = new URL(uri)
    if (target.protocol !== 'mongodb:' || target.hostname !== '127.0.0.1' || !target.port ||
        target.port === '27183' || target.username || target.password ||
        [...target.searchParams].some(([key,value]) => key !== 'replicaSet' || !/^[A-Za-z0-9_-]+$/.test(value)) ||
        !/^\/omnilist_[a-z0-9_]*disposable[a-z0-9_]*$/i.test(target.pathname)) {
        throw new Error('The audit requires an explicitly named disposable loopback database.')
    }
    return target.pathname.slice(1)
}

async function audit(db) {
    const results = {
        rows:0, attached:0, thinRows:0, privateRows:0, recoverableSnapshots:0,
        unsupportedOrMissingRef:0, legacyGames:0, sourceKeys:0, duplicateOwnerSourceGroups:0,
        duplicateOwnerSourceRows:0, orphanedBindings:0,
    }
    const exact = new Map(), ownerRef = new Map(), attached = new Map()
    const items = db.collection('listItems').find({}, {projection:{
        user:1, catalogEntityId:1, mediaIdentityId:1, mediaType:1, animeId:1, mediaId:1,
        source:1, sourceId:1, externalId:1, entityRef:1, title:1, image:1, genres:1, companionPrivate:1,
    }})
    for await (const item of items) {
        results.rows++
        if (item.companionPrivate) results.privateRows++
        if (item.catalogEntityId) {
            results.attached++
            attached.set(String(item.catalogEntityId),item.catalogEntityId)
        } else results.thinRows++
        if (item.title && (item.image || item.genres?.length)) results.recoverableSnapshots++
        const ref = entityRefFromPayload(item)
        const kind = item.mediaType ?? ref?.domain ?? 'ANIME'
        if (['GAME','VN','AVN'].includes(kind)) {
            if (!item.catalogEntityId) results.legacyGames++
            continue
        }
        try {
            if (!ref || (!supported[kind] && !item.catalogEntityId)) throw new Error('Unsupported source')
            const normalized = ref.provider === 'OMNILIST' && item.catalogEntityId &&
                ref.domain === kind && ref.externalId === String(item.catalogEntityId)
                ? ref : websiteRef(kind, ref.provider, ref.externalId)
            const ownerKey = String(item.user) + ':' + normalized.key
            ownerRef.set(ownerKey,(ownerRef.get(ownerKey) ?? 0) + 1)
            const count = exact.get(normalized.key) ?? 0
            exact.set(normalized.key,count + 1)
        } catch { results.unsupportedOrMissingRef++ }
    }
    results.sourceKeys = exact.size
    for (const count of ownerRef.values()) if (count > 1) {
        results.duplicateOwnerSourceGroups++
        results.duplicateOwnerSourceRows += count
    }
    const ids = [...attached.values()]
    for (let index = 0; index < ids.length; index += 500) {
        const batch = ids.slice(index,index+500)
        results.orphanedBindings += batch.length - await db.collection('catalogEntities').countDocuments({_id:{$in:batch}})
    }
    return results
}

async function run(uri) {
    const database = localTarget(uri)
    const client = new MongoClient(uri,{serverSelectionTimeoutMS:4000,directConnection:true})
    try {
        await client.connect()
        return await audit(client.db(database))
    } finally {
        await client.close()
    }
}

if (require.main === module) {
    run(process.env.OMNILIST_SAVED_WORK_AUDIT_URI)
        .then(result => console.log(JSON.stringify(result,null,2)))
        .catch(error => { console.error(error.message); process.exitCode = 1 })
}
module.exports = {audit,localTarget}
