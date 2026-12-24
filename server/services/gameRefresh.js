const {randomUUID} = require('node:crypto')
const {Job, Source, Entity, fetchSource, snapshotPatch} = require('./gameCatalog')
const {available, lastGood, recentRunLimit} = require('./gameRefreshQueue')
const {providerWaits} = require('../providers/budget')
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
        const result = await gameArtwork(await fetchSource(source),true)
        if (!await Job.exists(ownsLease(ownership))) return true
        const snapshot = snapshotPatch(result,source.metadata)
        const current = await Source.findByIdAndUpdate(source._id,{$set:snapshot},{new:true}).lean()
        if (!current) {
            await finish(ownership,'missing-source',null)
            return true
        }
        // An exact successful refresh repairs a formerly link-only game.
        if (current.metadata?.title && (current.source!=='F95' || current.metadata.threadId===current.externalId)) {
            await Entity.updateOne({_id:current.entityId,workState:'details-under-review',provisionalOwner:null,mergedInto:null},
                {$set:{workState:'identified'}})
        }
        // Searchable title follows the preferred VNDB record, or the F95-only title.
        if (source.source === 'VNDB' || !await Source.exists({entityId:current.entityId,source:'VNDB'})) {
            await Entity.updateOne({_id:current.entityId,$or:[{'overrides.title':{$exists:false}},{'overrides.title':''}]},
                {$set:{title:result.metadata.title}})
        }
        await finish(ownership,'refreshed',current)
    } catch (error) {
        if (!await Job.exists(ownsLease(ownership))) return true
        const code = error.code ?? 'unavailable'
        if (code === 'rate_limited') {
            const wait = (await providerWaits([source.source])).get(source.source)
            const nextAt = new Date(Math.max(+wait || 0,Date.now() + Math.max(error.retryAfter ?? 0,1) * 1000))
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
