const {randomUUID} = require('node:crypto')
const {Job, Source, fetchSource, saveGameSnapshot, refreshGamePage} = require('./gameCatalog')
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
// Lease only explicitly requested public IDs. The page is built entirely
// from provider data. No owner, tab text or return URL goes to the catalog.
async function archiveInterest() {
    const {Observation}=require('../models/discovery')
    const {sourceIdentity}=require('../utils/gameInput')
    const {verifiedGameSource}=require('./gamePageDetails')
    const {materializeSource}=require('./gameCatalog')
    const lease=new Date(Date.now()+120000)
    const filter={provider:'F95',kind:'discovered',state:'watchlist',decision:'unresolved',entityId:null}
    const row=await Observation.findOneAndUpdate({...filter,archiveAt:{$lte:new Date()}},
        {$set:{archiveAt:lease},$inc:{archiveAttempts:1}},{new:true,sort:{archiveAt:1}})
        .select('threadId +archiveAttempts').lean()
    if (!row) return false
    const locked={...filter,_id:row._id,archiveAt:lease}
    let retry
    try {
        const identity=sourceIdentity('F95',row.threadId)
        const key={source:'F95',externalId:row.threadId}
        const source=await Source.findOne(key).lean()
        if (!verifiedGameSource(source)) {
            const result=await fetchSource(identity)
            if (!verifiedGameSource({...identity,metadata:result.metadata,lastSuccessAt:new Date()})) throw Error('Unexpected thread')
            const saved=await gameArtwork(result)
            if (await Observation.exists(locked)) {
                if (source) {
                    const updated=await saveGameSnapshot(source,saved)
                    if (updated) await refreshGamePage(updated.entityId)
                } else if (!await Source.exists(key)) await materializeSource(identity,saved,undefined)
            }
        }
    } catch (error) {
        if (error.code==='rate_limited'||row.archiveAttempts<5&&!['not_found','disabled'].includes(error.code))
            retry=new Date(Date.now()+1000*Math.max(error.retryAfter||0,Math.min(3600,15*2**row.archiveAttempts)))
    }
    await Observation.updateOne(locked,retry?{$set:{archiveAt:retry}}:{$unset:{archiveAt:1,archiveAttempts:1}})
    return true
}

// A single web dyno can drain the same durable, leased jobs as the standalone worker.
// Only jobs already queued by the application are eligible. Never scan the user's library.
function startRefreshWorker() {
    let timer, active, stopped = false
    async function tick() {
        let worked = false
        try {
            worked = await runRefreshJob() || await runPageLookup() || await archiveInterest()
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

module.exports = {archiveInterest, runRefreshJob, startRefreshWorker}
