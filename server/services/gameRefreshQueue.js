const {Types} = require('mongoose')
const Job = require('../models/gameRefreshJob')

const sourceCooldownMs = 60_000
const refreshProviders = ['VNDB','F95']
const recentRunLimit = 1500
const available = source => refreshProviders.includes(source.source) &&
    (source.source !== 'F95' || Boolean(process.env.F95_PROVIDER && process.env.F95_PROVIDER !== 'disabled'))

function lastGood(source) {
    if (!source?.lastSuccessAt) return null
    const {currentVersion,status} = source.metadata ?? {}
    return {currentVersion:typeof currentVersion === 'string' ? currentVersion : null,
        publisherStatus:typeof status === 'string' ? status : 'unknown',
        lastSuccessAt:source.lastSuccessAt}
}

async function enqueueRefresh(source, force = false, {session, explicit = false} = {}) {
    if (!available(source)) return null
    const now = new Date()
    if (!force && source.freshUntil && +source.freshUntil > +now) return null
    const defaults = {state:'pending', attempts:0, nextAt:now, runId:new Types.ObjectId(),
        retryMode:explicit ? 'explicit' : 'automatic', createdAt:now, updatedAt:now}
    try {
        await Job.updateOne({_id:source._id},{$setOnInsert:defaults},{upsert:true,session,timestamps:false})
    } catch (error) {
        if (error.code !== 11000 || session) throw error
    }
    const current = await Job.findById(source._id).select('-recentRuns').session(session).lean()
    if (!current) return null
    const terminal = ['done','failed'].includes(current.state)
    const eligibleAt = new Date(+new Date(current.finishedAt ?? current.updatedAt ?? 0) + sourceCooldownMs)
    if (terminal && (force || current.state === 'done') && (explicit || eligibleAt <= now)) {
        const filter = {_id:source._id, state:current.state, runId:current.runId ?? null}
        await Job.updateOne(filter,{$set:{state:'pending', attempts:0, runId:new Types.ObjectId(),
            retryMode:explicit ? 'explicit' : 'automatic', nextAt:eligibleAt > now ? eligibleAt : now},
        $unset:{finishedAt:1,leaseToken:1,leaseUntil:1,error:1}},{session})
    } else if (!terminal && !current.runId) {
        // An upgraded worker can finish a job that was queued before run IDs existed.
        await Job.updateOne({_id:source._id,state:current.state,runId:null},{$set:{runId:defaults.runId}},
            {session,timestamps:false})
    }
    return Job.findById(source._id).select('-recentRuns').session(session).lean()
}

module.exports = {enqueueRefresh, available, lastGood, refreshProviders, sourceCooldownMs, recentRunLimit}
