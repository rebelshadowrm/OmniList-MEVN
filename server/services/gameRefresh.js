const {randomUUID} = require('node:crypto')
const {Job, Source, Entity, fetchSource, snapshotPatch} = require('./gameCatalog')

async function runRefreshJob() {
    const now = new Date(), leaseToken = randomUUID()
    const job = await Job.findOneAndUpdate({$or: [
        {state: 'pending', nextAt: {$lte: now}}, {state: 'running', leaseUntil: {$lt: now}},
    ]}, {$set: {state: 'running', leaseToken, leaseUntil: new Date(+now + 120_000)}, $inc: {attempts: 1}}, {new: true, sort: {nextAt: 1}})
    if (!job) return false
    const ownership = {_id: job._id, leaseToken}
    const source = await Source.findById(job._id)
    try {
        if (source) {
            const result = await fetchSource(source)
            if (!await Job.exists({...ownership, leaseUntil: {$gt: new Date()}})) return true
            await Source.updateOne({_id: source._id}, {$set: snapshotPatch(result)})
            // Searchable title follows the preferred VNDB record, or the F95-only title.
            if (source.source === 'VNDB' || !await Source.exists({entityId: source.entityId, source: 'VNDB'})) {
                await Entity.updateOne({_id: source.entityId, $or: [{'overrides.title': {$exists: false}}, {'overrides.title': ''}]}, {$set: {title: result.metadata.title}})
            }
        }
        await Job.updateOne(ownership, {$set: {state: 'done', error: null}})
    } catch (error) {
        if (!await Job.exists(ownership)) return true
        if (source) await Source.updateOne({_id: source._id}, {$set: {lastAttemptAt: new Date(), error: {code: error.code ?? 'unavailable', message: error.status ? error.message : 'Refresh failed', at: new Date()}}})
        const retryable = !['not_found', 'schema_mismatch', 'disabled'].includes(error.code) && job.attempts < 5
        await Job.updateOne(ownership, {$set: {state: retryable ? 'pending' : 'failed', error: error.code ?? 'unavailable', nextAt: new Date(Date.now() + Math.max(error.retryAfter ?? 0, 30 * 2 ** (job.attempts - 1)) * 1000)}})
    }
    return true
}
module.exports = {runRefreshJob}
