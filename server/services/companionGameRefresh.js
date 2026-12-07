const mongoose = require('mongoose')
const {createHash} = require('node:crypto')
const Batch = require('../models/gameRefreshBatch')
const Device = require('../models/companionDevice')
const Item = require('../models/mediaListItem')
const {Entity,Job,Source} = require('./gameCatalog')
const {enqueueRefresh,lastGood,refreshProviders,sourceCooldownMs} = require('./gameRefreshQueue')
const {providerWaits,reserve} = require('../providers/budget')
const {ApiError} = require('../utils/companionInput')

const limits = {maxGames:20,maxSources:40,receiptSeconds:86400}
const missing = () => new ApiError(404,'not_found','Game refresh batch not found.')

async function ownedGames(owner, gameIds, session) {
    const tracked = await Item.distinct('catalogEntityId',{user:owner,mediaType:'GAME',catalogEntityId:{$in:gameIds}})
        .session(session)
    const current = await Entity.distinct('_id',{_id:{$in:tracked},kind:{$in:['GAME','VN','AVN',null]},
        provisionalOwner:null,mergedInto:null}).session(session)
    return new Set(current.map(String))
}

async function plan(owner, gameIds, session) {
    const allowed = await ownedGames(owner,gameIds,session)
    const rows = await Source.find({entityId:{$in:[...allowed]},source:{$in:refreshProviders}})
        .sort({_id:1}).limit(limits.maxSources + 1).session(session).lean()
    if (rows.length > limits.maxSources) throw new ApiError(422,'refresh_source_limit','Split the request into smaller game batches.')
    const byGame = new Map()
    for (const source of rows) {
        const gameId = String(source.entityId)
        if (!byGame.has(gameId)) byGame.set(gameId,[])
        const job = await enqueueRefresh(source,true,{session,explicit:true})
        byGame.get(gameId).push({sourceRecordId:source._id,provider:source.source,runId:job?.runId,lastGood:lastGood(source)})
    }
    return gameIds.map(gameId => {
        const sources = byGame.get(gameId) ?? []
        return {gameId,state:sources.length ? 'accepted' : allowed.has(gameId) ? 'missing-source' : 'not-tracked',sources}
    })
}

function verifyReplay(batch, digest) {
    if (batch.digest !== digest) throw new ApiError(409,'idempotency_conflict','Idempotency key was used for a different game batch.')
    if (+batch.expiresAt <= Date.now()) throw new ApiError(410,'receipt_expired','Start a new refresh request with a new key.')
    return batch
}

async function submit(owner, device, key, gameIds) {
    const digest = createHash('sha256').update(JSON.stringify(gameIds)).digest('hex')
    const filter = {owner,key}
    const session = await mongoose.startSession()
    let batch
    try {
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                await session.withTransaction(async () => {
                    const active = await Device.updateOne({_id:device.id,owner,clientId:'omnilist-desktop',state:'active',
                        sessionVersion:device.sessionVersion,expiresAt:{$gt:new Date()}},{$inc:{gameRefreshFence:1}},
                    {session,timestamps:false})
                    if (!active.matchedCount) {
                        throw new ApiError(403,'insufficient_scope','An active OmniList Desktop session is required.')
                    }
                    const existing = await Batch.findOne(filter).session(session).lean()
                    if (existing) {
                        batch = verifyReplay(existing,digest)
                        return
                    }
                    await reserve('COMPANION_GAME_REFRESH:' + owner,session)
                    const rows = await plan(owner,gameIds,session)
                    const [created] = await Batch.create([{...filter,digest,rows,
                        expiresAt:new Date(Date.now() + limits.receiptSeconds * 1000)}],{session})
                    batch = created.toObject()
                },{readConcern:{level:'snapshot'}, writeConcern:{w:'majority'}})
                break
            } catch (error) {
                if (error.code !== 11000 && error.status !== 429) throw error
                const existing = await Batch.findOne(filter).lean()
                if (existing) {
                    batch = verifyReplay(existing,digest)
                    break
                }
                if (error.status === 429 || attempt === 2) throw error
            }
        }
    } finally {
        await session.endSession()
    }
    return receipt(owner,batch)
}

function outcome(reference, source, job, quotaUntil, now) {
    const {sourceRecordId,provider,runId} = reference
    const id = {sourceRecordId:String(sourceRecordId),provider}
    if (!runId) return {...id,state:'provider-disabled',terminal:true,lastGood:reference.lastGood ?? null}
    id.runId = String(runId)
    const latest = lastGood(source) ?? reference.lastGood ?? null
    const recorded = job?.recentRuns?.find(run => String(run.runId) === id.runId)
    if (recorded) return {...id,state:recorded.outcome,terminal:true,lastGood:recorded.lastGood ?? null,
        finishedAt:recorded.finishedAt,...(recorded.error && {errorCode:recorded.error}),
        ...(recorded.outcome === 'provider-failed' && {retryAt:new Date(+recorded.finishedAt + sourceCooldownMs)})}
    if (!source) return {...id,state:'missing-source',terminal:true,lastGood:latest}
    if (!job || String(job.runId) !== id.runId || ['done','failed'].includes(job.state)) {
        return {...id,state:'result-unavailable',terminal:true,lastGood:latest}
    }
    const active = {...id,terminal:false,lastGood:latest}
    if (job.state === 'running') return {...active,state:'running'}
    const wait = Math.max(+job.nextAt || 0,+quotaUntil || 0)
    if (job.error && job.error !== 'rate_limited') return {...active,state:'provider-failed',errorCode:job.error,
        retryAt:job.nextAt}
    if (wait > now) return {...active,state:'quota-wait',retryAt:new Date(wait),
        ...(job.error && {errorCode:job.error})}
    return {...active,state:'queued'}
}

async function receipt(owner, batch) {
    const allowed = await ownedGames(owner,batch.rows.map(row => row.gameId))
    const refs = batch.rows.filter(row => allowed.has(String(row.gameId))).flatMap(row => row.sources)
    const sourceIds = refs.map(ref => ref.sourceRecordId)
    const runIds = refs.flatMap(ref => ref.runId ? [ref.runId] : [])
    const [sources,jobs,waits] = await Promise.all([
        Source.find({_id:{$in:sourceIds}}).select('entityId metadata.currentVersion metadata.status lastSuccessAt').lean(),
        Job.aggregate([{$match:{_id:{$in:sourceIds}}},{$project:{state:1,error:1,nextAt:1,runId:1,
            recentRuns:{$filter:{input:{$ifNull:['$recentRuns',[]]},as:'run',cond:{$in:['$$run.runId',runIds]}}}}}]),
        providerWaits(refreshProviders),
    ])
    const bySource = new Map(sources.map(source => [String(source._id),source]))
    const byJob = new Map(jobs.map(job => [String(job._id),job]))
    const now = Date.now()
    const rows = batch.rows.map(row => {
        const gameId = String(row.gameId)
        if (!allowed.has(gameId) || row.state === 'not-tracked') return {gameId,state:'not-tracked',sources:[]}
        return {gameId,state:row.state,sources:row.sources.map(reference => {
            const id = String(reference.sourceRecordId)
            const source = bySource.get(id)
            if (source && String(source.entityId) !== gameId) {
                return {sourceRecordId:id,provider:reference.provider,state:'missing-source',terminal:true,
                    lastGood:reference.lastGood ?? null}
            }
            return outcome(reference,source,byJob.get(id),waits.get(reference.provider),now)
        })}
    })
    return {batchId:String(batch._id),expiresAt:batch.expiresAt,
        state:rows.some(row => row.sources.some(source => !source.terminal)) ? 'pending' : 'complete',rows}
}

async function status(owner,batchId) {
    const batch = await Batch.findOne({_id:batchId,owner,expiresAt:{$gt:new Date()}}).lean()
    if (!batch) throw missing()
    return receipt(owner,batch)
}

module.exports = {limits,submit,status}
