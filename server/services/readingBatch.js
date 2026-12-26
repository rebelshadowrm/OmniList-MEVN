const {createHash, randomUUID} = require('node:crypto')
const Batch = require('../models/readingBatch')
const Candidate = Batch.Candidate
const {ApiError} = require('../utils/companionInput')
const {catalogUrl} = require('../utils/readerLocation')

const leaseMs = 120_000
const providerEligibleRows = 3
const localScanLimit = 30
const chunkBudgetMs = 10_000
const pageSize = 50
const retryable = new Set(['reading_resolution_changed', 'concurrent_change'])
const missing = () => new ApiError(404, 'not_found', 'Reading batch or source not found')
const invalidChoice = () => new ApiError(409, 'reading_choice_changed', 'Read the current choices before reviewing this source.')

function action(row, now) {
    const {outcome, retryAt} = row
    if (!outcome) return 'process'
    if (outcome.state === 'review') return outcome.choicesComplete ? 'choose-edition' :
        outcome.reason === 'duplicate-tracking' ? 'reconcile-tracking' : 'review-evidence'
    if (outcome.state !== 'deferred') return undefined
    if (outcome.reason === 'providers-disabled') return 'configure-providers'
    if (outcome.reason === 'authentication_required') return 'authenticate-provider'
    if (outcome.reason === 'blocked') return 'check-provider-access'
    return +retryAt > now ? 'wait-until-retry' : 'process'
}

function receipt(batch, offset = 0, now = Date.now()) {
    const counts = {queued:0, deferred:0, linked:0, tentative:0, review:0}
    let retryAt = Infinity
    const outcomes = batch.rows.map(row => {
        const outcome = row.outcome ?? {state:'queued', ...(batch.savedWorkRevision && {resolution:'not-searched'})}
        counts[outcome.state]++
        if (row.retryAt) retryAt = Math.min(retryAt, +row.retryAt)
        const nextAction = batch.savedWorkRevision && action(row, now)
        return {sourceKey:row.capture.sourceKey, ...outcome,
            ...(outcome.state==='review' && {conflictId:String(batch._id)+':'+row.capture.sourceKey}),
            ...(nextAction && {nextAction}), ...(row.retryAt && {retryAt:row.retryAt})}
    })
    const remaining = counts.queued + counts.deferred
    const state = !remaining ? 'complete' : +batch.lease?.until > now ? 'processing'
        : counts.queued === batch.rows.length ? 'staged' : 'pending'
    const next = offset + pageSize
    return {batchId:String(batch._id), state, total:batch.rows.length, remaining, counts,
        ...(batch.importId && {importId:batch.importId,totalEntries:batch.totalEntries,resultVersion:batch.resultVersion??0}),
        ...(batch.batchNumber && {batchNumber:batch.batchNumber,totalBatches:batch.totalBatches}),
        ...(batch.savedWorkRevision && remaining && {requiresClient:!batch.queueProviders}),
        ...(batch.queueProviders && {background:true}),
        outcomes:outcomes.slice(offset, next), ...(next < outcomes.length && {nextOffset:next}),
        ...(!counts.queued && retryAt > now && Number.isFinite(retryAt) && {retryAt:new Date(retryAt)})}
}

async function status(owner, batchId, offset) {
    const batch = await Batch.findOne({_id:batchId, owner})
        .select('lease savedWorkRevision queueProviders importId totalEntries resultVersion batchNumber totalBatches rows.capture.sourceKey rows.outcome rows.retryAt').lean()
    if (!batch) throw missing()
    return receipt(batch, offset)
}

async function stage(owner, key, input) {
    const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex')
    const selector = {owner, key}
    if (input.queueProviders && !await Batch.exists(selector) &&
        await Batch.countDocuments({owner,lookupAt:{$exists:true}}).limit(24) >= 24) {
        throw new ApiError(429,'reading_queue_busy','Waiting for earlier reading batches to finish.',{retryAfter:5})
    }
    if (input.importId) return stageImport(owner,key,input,digest)
    try {
        const now = new Date()
        await Batch.updateOne(selector, {$setOnInsert:{digest, allowProviders:input.queueProviders || input.allowProviders,
            ...(input.queueProviders && {queueProviders:true,lookupAt:now,localPass:true}),
            ...(input.batchNumber && {batchNumber:input.batchNumber,totalBatches:input.totalBatches}),
            savedWorkRevision:input.savedWorkRevision, createdAt:now, updatedAt:now,
            rows:input.captures.map((capture,i) => ({capture,...(input.expected && {expected:input.expected[i]})}))}}, {upsert:true, timestamps:false, writeConcern:{w:'majority'}})
    } catch (error) {
        if (error.code !== 11000) throw error
    }
    const batch = await Batch.findOne(selector).select('digest lease savedWorkRevision queueProviders importId totalEntries resultVersion batchNumber totalBatches rows.capture.sourceKey rows.outcome rows.retryAt').lean()
    if (batch.digest !== digest) throw new ApiError(409, 'idempotency_conflict', 'Idempotency key was used for a different reading batch.')
    return receipt(batch)
}

// Each acknowledged batch is the immutable predecessor for the next one.
// A unique ordinal and source index make concurrent replays idempotent.
async function stageImport(owner,key,input,digest) {
    const {importId,batchNumber,totalBatches,totalEntries,captures} = input
    const conflict = () => new ApiError(409,'import_conflict','Reading import key, source or totals changed.')
    const filter = {owner,importId,batchNumber}
    const previous = batchNumber===1 ? null : await Batch.findOne({owner,importId,
        batchNumber:batchNumber-1,totalBatches,totalEntries}).select('acceptedThrough').lean()
    if (batchNumber>1 && !previous) throw conflict()
    const acceptedThrough = (previous?.acceptedThrough??0)+captures.length
    const left=totalBatches-batchNumber
    if (totalEntries-acceptedThrough<left || totalEntries-acceptedThrough>50*left) throw conflict()
    try {
        await Batch.updateOne({...filter,key,digest},{$setOnInsert:{totalEntries,totalBatches,acceptedThrough,
            savedWorkRevision:1,queueProviders:true,allowProviders:true,localPass:true,lookupAt:new Date(),
            rows:captures.map(capture=>({capture}))}},{upsert:true,writeConcern:{w:'majority'}})
    } catch (error) {
        if (error.code!==11000) throw error
    }
    const batch=await Batch.findOne({...filter,key,digest}).select('_id').lean()
    if (!batch) throw conflict()
    return {importId,batchId:String(batch._id),batchNumber,totalBatches,totalEntries,acceptedThrough,total:captures.length}
}

// Paged result history. Version counters are incremented with each row commit,
// including later conflict decisions. Nothing depends on arrival order or time.
async function history(owner,importId,after,summary=false) {
    const docs=await Batch.find({owner,importId,batchNumber:{$gt:after}}).sort('batchNumber').limit(51)
        .select(summary?'batchNumber totalBatches totalEntries acceptedThrough resultVersion':
            'batchNumber totalBatches totalEntries acceptedThrough resultVersion rows.capture.sourceKey rows.capture.title rows.outcome.state rows.outcome.mediaId rows.outcome.trackingId rows.outcome.resolution rows.outcome.associated rows.outcome.needsData rows.outcome.ticket rows.selectedChoice').lean()
    if (!docs.length) throw missing()
    const {totalEntries,totalBatches}=docs[0]
    const batches=docs.slice(0,50).map(batch=>({
        batchId:String(batch._id),batchNumber:batch.batchNumber,resultVersion:batch.resultVersion??0,
        acceptedThrough:batch.acceptedThrough,entries:batch.rows?.map(({capture,outcome,selectedChoice})=>({
            sourceKey:capture.sourceKey,title:capture.title,...(outcome??{state:'queued'}),
            ...((outcome?.state==='review'||selectedChoice)&&{conflictId:batch._id+':'+capture.sourceKey}),
            ...(selectedChoice&&{selectedChoice})
        }))
    }))
    return {ownerId:owner,importId,totalEntries,totalBatches,batches,...(docs.length>50&&{next:batches.at(-1).batchNumber})}
}

async function readSource(owner, batchId, sourceKey) {
    const filter = {'capture.sourceKey':sourceKey}
    const batch = await Batch.findOne({_id:batchId, owner, rows:{$elemMatch:filter}},
        {rows:{$elemMatch:filter},savedWorkRevision:1}).lean()
    const row = batch?.rows[0]
    if (!row || catalogUrl(row.capture.source?.resumeUrl)) throw missing()
    const full = batch.savedWorkRevision && row.outcome?.state === 'review' ?
        await Candidate.find({owner,batchId,sourceKey}).select('choiceId selection.item.identity').lean() : []
    const nextAction = batch.savedWorkRevision && action(row,Date.now())
    return {capture:row.capture, ...(batch.savedWorkRevision && row.selectedChoice && {selectedChoice:row.selectedChoice}),
        outcome:{...(row.outcome ?? {state:'queued', ...(batch.savedWorkRevision && {resolution:'not-searched'})}),
        ...(nextAction && {nextAction})},
        ...(row.retryAt && {retryAt:row.retryAt}),
        ...(full.length && {connectorChoices:full.flatMap(({choiceId,selection}) => selection?.item?.identity ?
            [{choiceId,identity:selection.item.identity}] : [])})}
}

async function claim(owner, batchId, token, extra = {}) {
    const now = new Date()
    return Batch.findOneAndUpdate({_id:batchId, owner, ...extra,
        $or:[{'lease.until':{$exists:false}}, {'lease.until':{$lte:now}}]},
    {$set:{lease:{token, until:new Date(+now + leaseMs)}}}, {new:true, writeConcern:{w:'majority'}}).lean()
}

function release(batch, token) {
    return Batch.updateOne({_id:batch._id, 'lease.token':token}, {$unset:{lease:1}})
}

async function checkpoint(batch, token, index, {outcome, choices, retryAt, selectedChoice}, session) {
    const path = 'rows.' + index + '.'
    const update = {$set:{[path + 'outcome']:outcome}, $unset:{}, $inc:{[path + 'attempts']:1}}
    if (batch.importId) update.$inc.resultVersion=1
    if (selectedChoice) update.$set[path + 'reviewedMediaId'] = batch.rows[index].outcome.mediaId
    const pointers = choices?.map(({choiceId}) => ({choiceId}))
    for (const [field, value] of Object.entries({choices:pointers, retryAt, selectedChoice})) {
        if (value === undefined) update.$unset[path + field] = 1
        else update.$set[path + field] = value
    }
    // The worker skips a finished review row. A verified choice can commit
    // atomically with its binding without taking the worker's batch lease.
    const review = selectedChoice && batch.savedWorkRevision === 1 && session
    const row = batch.rows[index]
    const guard = review ? {
        savedWorkRevision:1,
        [path+'capture.sourceKey']:row.capture.sourceKey,
        [path+'outcome.state']:'review',
        [path+'outcome.evidenceRevision']:row.outcome.evidenceRevision,
        ...(row.outcome.ticket ? {[path+'outcome.ticket']:true} : {
            [path+'outcome.saved.trackingRevision']:row.outcome.saved.trackingRevision,
            [path+'outcome.saved.mediaRevision']:row.outcome.saved.mediaRevision,
        }),
        ...(selectedChoice === 'new-page' ? {[path+'outcome.ticket']:true} : selectedChoice === 'keep-separate' ? {[path+'outcome.choicesComplete']:true} :
            {[path+'choices.choiceId']:selectedChoice}),
        [path+'selectedChoice']:{$exists:false},
        [path+'retryAt']:{$exists:false},
    } : {'lease.token':token, 'lease.until':{$gt:new Date()}}
    const result = await Batch.updateOne({_id:batch._id, owner:batch.owner, ...guard},
        update, session ? {session} : {writeConcern:{w:'majority'}})
    if (!result.matchedCount && review) throw invalidChoice()
    if (!result.matchedCount) throw new ApiError(409, 'reading_batch_lease_lost', 'Resume the batch to continue processing.')
    if (choices?.length) {
        const filter = {owner:batch.owner,batchId:batch._id,sourceKey:batch.rows[index].capture.sourceKey}
        await Candidate.deleteMany(filter,{session})
        await Candidate.insertMany(choices.map(selection => ({...filter,choiceId:selection.choiceId,selection})),{session})
    }
}

function retry(decision) {
    const seconds = Number.isFinite(decision.retryAfter) ? Math.max(1, decision.retryAfter) : 30
    return {outcome:{state:'deferred', reason:decision.reason ?? 'provider-unavailable'},
        retryAt:new Date(Date.now() + seconds * 1000)}
}

function createReadingBatchService({decide, persist}) {
    async function process(owner, device, batchId) {
        const token = randomUUID()
        const now = new Date()
        const batch = await claim(owner, batchId, token, {rows:{$elemMatch:{$or:[
            {outcome:{$exists:false}}, {retryAt:{$lte:now}},
        ]}}})
        if (!batch) return status(owner, batchId)
        try {
            const deadline = Date.now() + chunkBudgetMs
            let examined = 0
            const firstPass = batch.queueProviders && batch.rows.some(row => !row.outcome)
            for (const [index, row] of batch.rows.entries()) {
                if (firstPass && row.outcome) continue
                if (row.outcome && !(+row.retryAt <= +now)) continue
                // The remaining background rows already went through the internal pass.
                if (batch.queueProviders && !firstPass && examined>=providerEligibleRows) break
                if (examined >= localScanLimit || (examined && Date.now() >= deadline)) break
                // Keep the original provider-eligible prefix. Later rows may
                // advance only when the Website can resolve them without search.
                const localOnly = firstPass || examined >= providerEligibleRows
                examined++
                // A 120 s lease already covers a 10 s chunk. Both lookup and final
                // checkpoints test the token and expiration before committing.
                if (Date.now() + chunkBudgetMs >= +batch.lease.until) break
                const save = (result, session) => checkpoint(batch, token, index, result, session)
                const {capture} = row
                if (catalogUrl(capture.source?.resumeUrl)) {
                    await save({outcome:{state:'tentative',resolution:'incomplete',reason:'catalog-only'}})
                    continue
                }
                try {
                    const decision = await decide(owner, capture, batch.allowProviders, {localOnly, lookup:row.lookup,
                        checkpoint:async lookup => {
                            const update = await Batch.updateOne({_id:batch._id,'lease.token':token,'lease.until':{$gt:new Date()}},
                                {$set:{['rows.' + index + '.lookup']:lookup}}, {writeConcern:{w:'majority'}})
                            if (!update.matchedCount) throw new ApiError(409,'reading_batch_lease_lost','Resume the batch.')
                        }})
                    if (decision.state === 'needs-provider') {
                        if (firstPass) await save(retry({reason:'catalog-lookup',retryAfter:1}))
                        continue
                    }
                    if (decision.state === 'deferred' && (!batch.savedWorkRevision || batch.queueProviders)) await save(retry(decision))
                    else if (decision.state === 'deferred' && row.outcome?.state === 'deferred' &&
                        row.outcome.saved && decision.reason === row.outcome.reason && decision.provider === row.outcome.lookupProvider) {
                        // The observations and binding already committed. Retain the
                        // original revisions so a later retry cannot absorb owner edits.
                        await save({outcome:row.outcome,retryAt:retry(decision).retryAt})
                    }
                    else await persist({owner, device, batchId, capture, decision, save,importId:batch.importId,expected:row.expected,savedWorkRevision:batch.savedWorkRevision,
                        deferredBinding:row.outcome?.state === 'deferred' ? row.outcome.saved : undefined,
                        evidenceRevision:(row.attempts ?? 0) + 1,
                        ...(decision.state === 'deferred' && {retryAt:retry(decision).retryAt})})
                } catch (error) {
                    if (row.expected && ['reading_resolution_changed','match_changed','invalid_request'].includes(error.code)) {
                        await save({outcome:{state:'tentative',resolution:'incomplete',reason:'match-changed'}})
                        continue
                    }
                    if (!retryable.has(error.code)) throw error
                    const pending = retry({reason:'concurrent-change', retryAfter:1})
                    if (batch.savedWorkRevision) {
                        pending.outcome.resolution = 'retryable'
                        if (row.outcome?.saved) pending.outcome.saved = row.outcome.saved
                    }
                    await save(pending)
                }
            }
        } finally {
            await release(batch, token)
        }
        return status(owner, batchId)
    }

    async function review(owner, device, batchId, sourceKey, choiceId, revisions, websiteWorkId) {
        const token = randomUUID()
        const revised = await Batch.findOne({_id:batchId, owner, savedWorkRevision:1})
            .select('owner importId savedWorkRevision rows.capture rows.outcome rows.choices rows.selectedChoice rows.reviewedMediaId').lean()
        const batch = revised ?? await claim(owner, batchId, token)
        if (!batch) {
            await readSource(owner, batchId, sourceKey)
            throw new ApiError(409, 'reading_batch_busy', 'The batch is in use. Retry the review.')
        }
        try {
            const index = batch.rows.findIndex(row => row.capture.sourceKey === sourceKey)
            const row = batch.rows[index]
            if (!row || catalogUrl(row.capture.source?.resumeUrl)) throw missing()
            const originalMediaId = row.reviewedMediaId ?? row.outcome?.mediaId
            if (websiteWorkId && (!batch.savedWorkRevision || originalMediaId !== websiteWorkId)) throw missing()
            if (row.selectedChoice === choiceId) return row.outcome
            const keep = choiceId === 'keep-private'
            const separate = choiceId === 'keep-separate' && batch.savedWorkRevision === 1
            const pointer = row.choices?.find(choice => choice.choiceId === choiceId)
            const selection = pointer?.source ? pointer : pointer &&
                (await Candidate.findOne({owner,batchId,sourceKey,choiceId}).select('selection').lean())?.selection
            if (row.outcome?.state !== 'review') throw invalidChoice()
            if (row.outcome.ticket) {
                if (!batch.importId || websiteWorkId || revisions?.baseEvidenceRevision!==row.outcome.evidenceRevision ||
                    !(selection || choiceId==='new-page')) throw invalidChoice()
                return await persist({owner,device,batchId,importId:batch.importId,capture:row.capture,
                    savedWorkRevision:1,resolveTicket:true,
                    decision:selection ? {state:'select',selection} : {state:'new-page'},
                    save:(result,session)=>checkpoint(batch,token,index,{...result,selectedChoice:choiceId},session)})
            }
            if (!keep && !separate && !selection) throw invalidChoice()
            if (batch.savedWorkRevision && (keep || !row.outcome.choicesComplete ||
                revisions?.mediaRevision !== row.outcome.saved.mediaRevision ||
                (!websiteWorkId && revisions?.trackingRevision !== row.outcome.saved.trackingRevision) ||
                revisions?.baseEvidenceRevision !== row.outcome.evidenceRevision)) throw invalidChoice()
            // The Website reads the current binding alongside the original choices.
            // Compare that revision inside the transaction, including after progress edits.
            const previous = websiteWorkId ? {...row.outcome, saved:{...row.outcome.saved,
                trackingRevision:revisions.trackingRevision}} : row.outcome
            return await persist({owner, device, batchId, capture:row.capture, previous,savedWorkRevision:batch.savedWorkRevision,
                decision:keep ? {state:'keep'} : separate ? {state:'separate'} :
                    {state:'select', selection, reuseTrackingId:revisions?.reuseTrackingId}, save:async (result, session) => {
                    await checkpoint(batch, token, index, {...result, selectedChoice:choiceId}, session)
                }})
        } finally {
            if (!revised) await release(batch, token)
        }
    }
    return {stage, status, history, readSource, process, review}
}

module.exports = {createReadingBatchService}
