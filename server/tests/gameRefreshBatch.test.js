const test = require('node:test')
const assert = require('node:assert/strict')
const mongoose = require('mongoose')
const {MongoMemoryServer} = require('mongodb-memory-server-core')
const {createServer} = require('node:http')
const {once} = require('node:events')
const {Job, Source} = require('../services/gameCatalog')
const {sourceIdentity} = require('../utils/gameInput')
const {runRefreshJob} = require('../services/gameRefresh')

test('explicit F95 checks share one timestamp lookup and preserve changed, incomplete and replaced jobs', async t => {
    const db = await MongoMemoryServer.create()
    t.after(async () => { await mongoose.disconnect(); await db.stop() })
    await mongoose.connect(db.getUri())
    const ids = Array.from({length:11}, (_,i) => String(99100+i))
    const rows = await Promise.all(ids.map(id => {
        const ref = sourceIdentity('F95',id)
        return Source.create({...ref,entityId:new mongoose.Types.ObjectId(),fetchedVia:'self-hosted',
            lastSuccessAt:new Date(1700000000000),schemaVersion:1,changeToken:'1700000000',
            metadata:{title:'Example',threadId:id,threadUrl:ref.url,currentVersion:id===ids[10]?'':'1.0'}})
    }))
    await Job.insertMany(rows.map((row,i)=>({_id:row._id,runId:new mongoose.Types.ObjectId(),
        nextAt:new Date(1700000000000+i),retryMode:'explicit'})))
    const requests = []
    const server = createServer(async (req,res) => {
        requests.push(req.url)
        await Job.updateOne({_id:rows[8]._id},{$set:{runId:new mongoose.Types.ObjectId()}})
        res.setHeader('Content-Type','application/json')
        res.end(JSON.stringify(Object.fromEntries(ids.map(id=>[id,id===ids[9]?1700000001:1700000000]))))
    }).listen(0,'127.0.0.1')
    await once(server,'listening')
    const old = [process.env.F95_PROVIDER,process.env.F95_INDEXER_URL]
    t.after(() => {
        server.close()
        for (const [i,key] of ['F95_PROVIDER','F95_INDEXER_URL'].entries()) {
            if (old[i]===undefined) delete process.env[key]
            else process.env[key]=old[i]
        }
    })
    process.env.F95_PROVIDER='self-hosted'
    process.env.F95_INDEXER_URL='http://127.0.0.1:'+server.address().port
    assert.equal(await runRefreshJob(),true)
    assert.equal(requests.length,1)
    assert.deepEqual(requests[0].split('=')[1].split(',').sort(),ids.slice(0,10))
    assert.equal(await Job.countDocuments({state:'done','recentRuns.outcome':'refreshed'}),8)
    assert.equal(await Job.countDocuments({state:'pending',_id:{$in:rows.slice(8).map(r=>r._id)}}),3)
    assert.equal(await Source.countDocuments({freshUntil:{$gt:new Date()},'metadata.currentVersion':'1.0'}),8)

    // Pending peers share the exact quota boundary even when the worker
    // ticks several times before the next provider slot opens.
    const boundary = new Date(Date.now()+7543)
    await mongoose.connection.collection('gameProviderBudgets').updateOne({_id:'F95'},{$set:{nextAt:boundary}})
    for (let i=0;i<3;i++) await runRefreshJob()
    assert.equal(requests.length,1)
    assert.equal(await Job.countDocuments({state:'pending',nextAt:boundary,attempts:0}),3)
})
