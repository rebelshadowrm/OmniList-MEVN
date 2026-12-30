const {randomUUID} = require('node:crypto')
const {Job, Source, fetchSource, saveGameSnapshot, refreshGamePage} = require('./gameCatalog')
const {available, lastGood, recentRunLimit} = require('./gameRefreshQueue')
const {verifiedGameSource} = require('./gamePageDetails')
const {createF95Provider} = require('../providers/f95')
const {budgeted, providerWaits} = require('../providers/budget')
const {gameArtwork} = require('./pageArtwork')
const {runPageLookup} = require('./gamePageLookup')

const ownsLease = ownership => ({...ownership, leaseUntil:{$gt:new Date()}})

async function finish(ownership, outcome, source, error = null) {
    const current = await Job.findOne(ownsLease(ownership)).select('runId').lean()
    if (!current) return
    const finishedAt = new Date()
    const update = {$set:{state:outcome === 'refreshed' || outcome === 'missing-source' ? 'done' : 'failed',
        error,finishedAt}, $unset:{leaseToken:1,leaseUntil:1}}
    if (current.runId) update.$push = {recentRuns:{$each:[{
        runId:current.runId,outcome,error,finishedAt,lastGood:lastGood(source),
    }],$slice:-recentRunLimit}}
    await Job.updateOne(ownsLease(ownership),update)
}

// Only reuse a complete snapshot from the same indexer. F95Checker accepts
// ten thread IDs per timestamp request. Changed records still use /full.
function reusable(row, provider) {
    return row.source === 'F95' && row.fetchedVia === provider.fetchedVia &&
        row.schemaVersion === 1 && /^[1-9][0-9]*$/.test(row.changeToken) &&
        !row.error?.code && row.metadata?.currentVersion?.trim?.() && verifiedGameSource(row)
}

async function confirmUnchanged(source, ownership) {
    const now = new Date()
    const {_id,entityId,externalId,url,changeToken,updatedAt} = source
    if (!await Job.exists(ownsLease(ownership))) return
    const current = await Source.findOneAndUpdate({_id,entityId,externalId,url,source:'F95',changeToken,updatedAt},
        {$set:{lastAttemptAt:now,lastSuccessAt:now,freshUntil:new Date(+now + 6*3600000)}},{new:true}).lean()
    if (current) await finish(ownership,'refreshed',current)
    else await Job.updateOne(ownsLease(ownership),{$set:{state:'pending',nextAt:now},
        $inc:{attempts:-1},$unset:{leaseToken:1,leaseUntil:1}})
}

async function checkVersions(source, ownership) {
    const provider = createF95Provider()
    if (!reusable(source,provider)) return fetchSource(source)
    return budgeted('F95', async () => {
        const queued = await Job.find({state:'pending',retryMode:'explicit',nextAt:{$lte:new Date()}})
            .sort({nextAt:1}).limit(12).select('runId').lean()
        const peers = (await Source.find({_id:{$in:queued.map(j=>j._id)},source:'F95'}).lean())
            .filter(row=>reusable(row,provider)).slice(0,9)
        let changes
        try {
            changes = await provider.checkChanges([source,...peers].map(row=>row.externalId))
        } catch (error) {
            // One removed thread can invalidate a whole timestamp response.
            // Leave peers queued and check this thread alone.
            if (error.code !== 'schema_mismatch' || !peers.length) throw error
            changes = await provider.checkChanges([source.externalId])
        }
        const tokens = new Map(changes.map(c=>[c.threadId,c.changeToken]))
        // Peers may have been claimed, cancelled or replaced while awaiting the
        // indexer. Claim only the exact run whose token we just validated.
        await Promise.all(peers.map(async row=>{
            if (tokens.get(row.externalId) !== row.changeToken) return
            const ref = queued.find(j=>String(j._id)===String(row._id))
            if (!ref?.runId) return
            const lease = {_id:row._id,leaseToken:randomUUID()}
            const now = new Date()
            const result = await Job.updateOne({_id:row._id,runId:ref.runId,state:'pending',nextAt:{$lte:now}},
                {$set:{state:'running',leaseToken:lease.leaseToken,leaseUntil:new Date(+now+120000)},$inc:{attempts:1}})
            if (result.matchedCount) await confirmUnchanged(row,lease)
        }))
        const changeToken = tokens.get(source.externalId)
        if (changeToken !== source.changeToken) return provider.getThread(source.externalId,{changeToken})
        await confirmUnchanged(source,ownership)
        return null
    })
}

async function runRefreshJob() {
    const now = new Date(), leaseToken = randomUUID()
    const job = await Job.findOneAndUpdate({$or: [
        {state: 'pending', nextAt: {$lte: now}}, {state: 'running', leaseUntil: {$lt: now}},
    ]}, {$set: {state: 'running', leaseToken, leaseUntil: new Date(+now + 120_000)}, $inc: {attempts: 1}},
    {new:true,sort:{nextAt:1},projection:{recentRuns:0}})
    if (!job) return false
    const ownership = {_id: job._id, leaseToken}
    const source = await Source.findById(job._id)
    if (!source || !available(source)) {
        await finish(ownership,source ? 'provider-disabled' : 'missing-source',source,source ? 'disabled' : null)
        return true
    }
    try {
        const data = source.source === 'F95' && job.retryMode === 'explicit'
            ? await checkVersions(source,ownership) : await fetchSource(source)
        if (!data) return true
        const result = await gameArtwork(data,true)
        if (!await Job.exists(ownsLease(ownership))) return true
        const current = await saveGameSnapshot(source,result)
        if (!current) {
            await finish(ownership,'missing-source',null)
            return true
        }
        await refreshGamePage(current.entityId)
        await finish(ownership,'refreshed',current)
    } catch (error) {
        if (!await Job.exists(ownsLease(ownership))) return true
        const code = error.code ?? 'unavailable'
        if (code === 'rate_limited') {
            const wait = (await providerWaits([source.source])).get(source.source)
            // The F95 budget records both the shared slot and upstream 429
            // cooldown. Rounding each job separately scatters the next batch.
            const nextAt = source.source === 'F95' && +wait > Date.now()
                ? wait
                : new Date(Math.max(+wait || 0,Date.now() + Math.max(error.retryAfter ?? 0,1) * 1000))
            await Job.updateOne(ownsLease(ownership),{$set:{state:'pending',error:code,nextAt},
                $inc:{attempts:-1},$unset:{leaseToken:1,leaseUntil:1}})
            return true
        }
        const at = new Date()
        const current = await Source.findByIdAndUpdate(source._id,{$set:{lastAttemptAt:at,
            error:{code,message:error.status ? error.message : 'Refresh failed',at}}},{new:true}).lean()
        if (!current || code === 'disabled') {
            await finish(ownership,current ? 'provider-disabled' : 'missing-source',current,code)
            return true
        }
        const retryable = job.retryMode !== 'explicit' && !['not_found','schema_mismatch'].includes(code) && job.attempts < 5
        if (retryable) {
            await Job.updateOne(ownsLease(ownership),{$set:{state:'pending',error:code,
                nextAt:new Date(+at + Math.max(error.retryAfter ?? 0,30 * 2 ** (job.attempts - 1)) * 1000)},
            $unset:{leaseToken:1,leaseUntil:1}})
        } else await finish(ownership,'provider-failed',current,code)
    }
    return true
}
// A single web dyno can drain the same durable, leased jobs as the standalone worker.
// Only jobs already queued by the application are eligible. Never scan the user's library.
function startRefreshWorker() {
    let timer, active, stopped = false
    async function tick() {
        let worked = false
        try {
            worked = await runRefreshJob() || await runPageLookup()
        } catch (error) {
            console.error('Game refresh queue unavailable', error.code ?? 'unknown')
        }
        if (!stopped) timer = setTimeout(() => { active = tick() }, worked ? 250 : 5000)
    }
    active = tick()
    return () => {
        stopped = true
        clearTimeout(timer)
        return active
    }
}

module.exports = {runRefreshJob, startRefreshWorker}
