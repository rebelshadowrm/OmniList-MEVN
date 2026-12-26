const Batch = require('../models/readingBatch')
const User = require('../models/user/user')
const {createReadingBatchService} = require('./readingBatch')
const {decide,persist} = require('./readingBatchCatalog')
const {runSavedReading} = require('./companion')

// A signed request already committed the captures. The account and batch
// lease are checked in the same transaction as the list and row receipt.
const service = createReadingBatchService({decide,
    persist:args => persist(args, apply => runSavedReading(args.owner,apply,true,async session => {
        if (!await User.exists({_id:args.owner,status:{$in:['OK',null]}}).session(session)) {
            throw Error('Reading account unavailable')
        }
    }))})

async function processNext(localPass) {
    const now = new Date(), until = new Date(+now+120000)
    const job = await Batch.findOneAndUpdate({queueProviders:true,lookupAt:{$lte:now},
        ...(localPass===undefined?{}:localPass?{localPass:true}:{localPass:{$ne:true}})},
        {$set:{lookupAt:until}}, {sort:{localPass:-1,lookupAt:1},new:true}).select('owner batchNumber totalBatches localPass').lean()
    if (!job) return false
    const result = await service.process(String(job.owner),null,String(job._id))
    const update = !result.remaining ? {$unset:{lookupAt:1,localPass:1}} :
        {$set:{localPass:result.counts.queued>0,lookupAt:new Date(Math.max(Date.now(),Date.parse(result.retryAt)||0))}}
    await Batch.updateOne({_id:job._id,lookupAt:until},update)
    return true
}

function worker(localPass) {
    let running, retryAt=0
    const timer = setInterval(() => {
        if (!running && Date.now()>=retryAt) running = processNext(localPass).catch(error => {
            retryAt=Date.now()+(error.code===8000 ? 60000 : 5000)
            console.error('Saved reading search will retry',error.name,error.code ?? '')
        }).finally(() => { running = null })
    },localPass ? 250 : 750)
    timer.unref()
    return () => { clearInterval(timer); return running }
}

// A blocked connector never occupies the internal matching worker. Each
// worker claims a durable batch only in its own phase.
function start() {
    const stops=[worker(true),worker(false)]
    return ()=>Promise.all(stops.map(stop=>stop()))
}

module.exports = {start,processNext}
