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

async function processNext() {
    const now = new Date(), until = new Date(+now+120000)
    const job = await Batch.findOneAndUpdate({queueProviders:true,lookupAt:{$lte:now}},
        {$set:{lookupAt:until}}, {sort:{localPass:-1,lookupAt:1},new:true}).select('owner batchNumber totalBatches localPass').lean()
    if (!job) return false
    const result = await service.process(String(job.owner),null,String(job._id))
    // Give the sender a chance to submit the next chunk. A disconnected
    // browser never prevents the last acknowledged chunk from finishing.
    const grace = job.localPass && !result.counts.queued && job.batchNumber < job.totalBatches ? 3500 : 0
    const update = !result.remaining ? {$unset:{lookupAt:1,localPass:1}} :
        {$set:{localPass:result.counts.queued>0,lookupAt:new Date(Math.max(Date.now()+grace,Date.parse(result.retryAt)||0))}}
    await Batch.updateOne({_id:job._id,lookupAt:until},update)
    return true
}

function start() {
    let running
    const timer = setInterval(() => {
        if (!running) running = processNext().catch(error => {
            console.error('Saved reading search will retry',error.name,error.code ?? '')
        }).finally(() => { running = null })
    },1500)
    timer.unref()
    return () => { clearInterval(timer); return running }
}

module.exports = {start,processNext}
