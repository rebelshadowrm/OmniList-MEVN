const mongoose = require('mongoose')
const {createHash, randomUUID} = require('node:crypto')
const {isDeepStrictEqual} = require('node:util')
const Catalog = require('./companionCatalog')
const Enrichment = require('./readingEnrichment')
const ReadingResolution = require('./readingResolution')
const Entity = require('../models/catalogEntity')
const Item = require('../models/mediaListItem')
const Device = require('../models/companionDevice')
const MaintainerReview = require('../models/readingMaintainerReview')
const {Account, Change, Receipt, Collection, ReadingRecovery} = require('../models/companion')
const {canonicalEntityRef} = require('../utils/entityRef')
const {defaults} = require('../utils/listTransferFormats')
const {ApiError, invalid, gameKinds, readingKinds} = require('../utils/companionInput')

const selected = '+mediaIdentityId +companion +companionPrivate +playedVersion +installedVersion +savedVersion +notes +personalTags'
const conflict = resourceId => new ApiError(409, 'revision_conflict', 'Resource has changed. Sync before retrying.', {resourceId})
const missing = () => new ApiError(404, 'not_found', 'Resource not found')

function checkLegacyTrackingWrite(current, baseRevision) {
    if (!current?.value.legacy) return
    if (current.sequence !== baseRevision) throw conflict(String(current.resourceId))
    throw new ApiError(409, 'legacy_tracking_read_only', 'Edit this legacy entry from your website profile')
}

async function transaction(owner, operation) {
    try {
        await Account.updateOne({_id: owner}, {$setOnInsert: {sequence: 0}}, {upsert: true})
    } catch (error) {
        if (error.code !== 11000) throw error
    }
    const session = await mongoose.startSession()
    let result
    try {
        await session.withTransaction(async () => {
            const account = await Account.findOneAndUpdate({_id: owner}, {$inc: {fence: 1}}, {new: true, session}).lean()
            const context = {owner, session, sequence: account.sequence}
            result = await operation(context)
            if (context.sequence !== account.sequence) {
                await Account.updateOne({_id: owner}, {$set: {sequence: context.sequence}}, {session})
            }
        }, {readConcern: {level: 'snapshot'}, writeConcern: {w: 'majority'}})
        return result
    } catch (error) {
        if ([20, 263].includes(error.code)) throw new ApiError(503, 'transactions_required', 'Companion persistence requires a MongoDB replica set')
        if (error.code === 11000) throw new ApiError(409, 'concurrent_change', 'A concurrent change collided with this request. Sync before retrying.')
        throw error
    } finally {
        await session.endSession()
    }
}

function versionValue(version) {
    if (!version?.value) return null
    const {value, channel, platform, sourceRecordId} = version
    return {value, ...(channel && {channel}), ...(platform && {platform}), ...(sourceRecordId && {sourceRecordId: String(sourceRecordId)})}
}

function trackingValue(item, media) {
    const personal = item.companion ?? {}
    return {
        media, status: item.status ?? 'planning',
        rating: item.rating >= 0 ? item.rating : null,
        progress: item.progress >= 0 ? item.progress : null,
        progressTotal: (item.progressTotal ?? item.totalEpisodes) >= 0 ? (item.progressTotal ?? item.totalEpisodes) : null,
        progressUnit: item.progressUnit ?? (defaults[item.mediaType]?.[1] ?? 'episodes'),
        completedChapter: personal.completedChapter ?? null, resumeChapter: personal.resumeChapter ?? null,
        lastPlayedVersion: versionValue(item.playedVersion),
        ...(item.savedVersion?.value && {lastSavedVersion: versionValue(item.savedVersion)}),
        following: personal.following ?? false,
        monitoring: personal.monitoring ?? null,
        ...(!item.catalogEntityId && item.companionPrivate !== true && {legacy: true}),
        readingSources: personal.readingSources ?? [],
        notes: item.notes || null, personalTags: item.personalTags ?? [],
        installedVersion: versionValue(item.installedVersion),
    }
}

async function record(context, type, resourceId, value, previous) {
    const deleted = value === null
    if (previous && previous.deleted === deleted && isDeepStrictEqual(previous.value, value)) return previous
    const change = {sequence: ++context.sequence, deleted, value}
    return Change.findOneAndUpdate({owner: context.owner, type, resourceId}, {$set: change},
        {upsert: true, new: true, session: context.session}).lean()
}

async function reconcile(context) {
    const {owner, session} = context
    const items = await Item.find({user: owner}).select(selected).sort('_id').session(session).lean()
    const changes = await Change.find({owner, type: 'tracking', deleted: false}).session(session).lean()
    const previous = new Map(changes.map(change => [String(change.resourceId), change]))
    const projected = new Map()
    const ids = [...new Set(items.map(item => item.catalogEntityId ?? item.mediaIdentityId).filter(Boolean).map(String))]
    const known = await Entity.find({_id: {$in: ids}, provisionalOwner: {$in: [owner, null]}, mergedInto: null}).session(session).lean()
    const identities = new Map(known.map(media => [String(media._id), media]))
    const itemMedia = new Map()
    for (const item of items) {
        const stored = String(item.catalogEntityId ?? item.mediaIdentityId ?? '')
        const media = identities.get(stored) ?? await Catalog.forLegacy(owner, item, session)
        const mediaId = String(media._id)
        identities.set(mediaId, media)
        itemMedia.set(String(item._id), mediaId)
        if (String(item.mediaIdentityId ?? '') !== mediaId) {
            await Item.updateOne({_id: item._id, user: owner}, {$set: {mediaIdentityId: mediaId}}, {session})
        }
    }
    const privateMedia = await Entity.find({provisionalOwner: owner, mergedInto: null}).sort('_id').session(session).lean()
    for (const media of privateMedia) identities.set(String(media._id), media)
    const catalog = await Catalog.describeAll([...identities.values()], session)
    for (const item of items) {
        const id = String(item._id)
        projected.set(id, await record(context, 'tracking', item._id, trackingValue(item, catalog.get(itemMedia.get(id))), previous.get(id)))
        previous.delete(id)
    }
    for (const entry of previous.values()) await record(context, 'tracking', entry.resourceId, null, entry)
    const identityChanges = await Change.find({owner, type: 'identity', deleted: false}).session(session).lean()
    const previousIdentities = new Map(identityChanges.map(change => [String(change.resourceId), change]))
    for (const media of privateMedia) {
        const id = String(media._id)
        await record(context, 'identity', media._id, catalog.get(id), previousIdentities.get(id))
        previousIdentities.delete(id)
    }
    for (const entry of previousIdentities.values()) await record(context, 'identity', entry.resourceId, null, entry)
    return projected
}

function serialize(change) {
    return {type: change.type, id: String(change.resourceId), revision: change.sequence, deleted: change.deleted, value: change.value}
}

function listShape(media) {
    const nativeGame = !media.provisional && gameKinds.includes(media.kind)
    const providerRef = media.externalRefs.find(ref => defaults[ref.domain]?.[0] === ref.provider && ref.domain !== 'GAME')
    const ref = nativeGame ? canonicalEntityRef({provider: 'OMNILIST', domain: 'GAME', externalId: media.id})
        : providerRef ? canonicalEntityRef(providerRef) : canonicalEntityRef({provider: 'OMNILIST', domain: media.kind, externalId: media.id})
    const numericId = ref.provider !== 'OMNILIST' && /^[1-9]\d*$/.test(ref.externalId) ? Number(ref.externalId) : undefined
    return {
        ...(nativeGame && {catalogEntityId: media.id}),
        ...(Number.isSafeInteger(numericId) && {mediaId: numericId, ...(ref.domain === 'ANIME' && {animeId: numericId})}),
        title: media.title, entityRef: ref, source: ref.provider, mediaType: ref.domain,
        externalId: ref.externalId, sourceId: ref.externalId, status: 'planning',
        progressUnit: defaults[ref.domain]?.[1] ?? (gameKinds.includes(media.kind) ? 'percent' : readingKinds.includes(media.kind) ? 'chapters' : 'episodes'),
        progress: -1, rating: -1, progressTotal: -1, totalEpisodes: -1,
    }
}

async function editTracking(context, entry, current, media) {
    const {owner, session} = context
    if ((current?.sequence ?? 0) !== entry.baseRevision) throw conflict(current ? String(current.resourceId) : entry.id)
    if (current?.value.media.provisional && (entry.delete || (media && current.value.media.id !== media.id))) {
        await MaintainerReview.updateOne({owner, trackingId:current.resourceId, state:'pending'},
            {$set:{state:'superseded'}}, {session})
    }
    if (entry.delete) {
        await ReadingRecovery.deleteMany({trackingId:current.resourceId,owner},{session})
        await Item.deleteOne({_id: current.resourceId, user: owner}, {session})
        return {type: 'tracking', id: String(current.resourceId)}
    }
    const item = current
        ? await Item.findOne({_id: current.resourceId, user: owner}).select(selected).session(session)
        : new Item({...listShape(media), user: owner, mediaIdentityId: media.id, companionPrivate: true})
    if (!item) throw missing()
    if (current && (media && current.value.media.id !== media.id ||
        ['completedChapter','resumeChapter','progress'].some(field =>
            Object.hasOwn(entry.patch,field) && entry.patch[field] !== current.value[field]))) {
        await Item.updateOne({_id:item._id,user:owner,'privateExactResume.resume':{$exists:true}},
            {$set:{'privateExactResume.stale':true}},{session})
    }
    if (current && media && current.value.media.id !== media.id) {
        const identity = listShape(media)
        for (const field of ['catalogEntityId', 'mediaId', 'animeId', 'title', 'entityRef', 'source', 'mediaType', 'externalId', 'sourceId']) {
            item[field] = identity[field]
        }
        item.mediaIdentityId = media.id
        if (media.provisional) item.companionPrivate = true
    }
    const {lastPlayedVersion, lastSavedVersion, following, monitoring, readingSources, completedChapter, resumeChapter, notes, ...shared} = entry.patch
    for (const [field, value] of Object.entries(shared)) item[field] = value ?? -1
    if (notes !== undefined) item.notes = notes ?? ''
    if (shared.progressTotal !== undefined) item.totalEpisodes = shared.progressTotal ?? -1
    for (const [field, version] of [['playedVersion', lastPlayedVersion], ['savedVersion', lastSavedVersion]]) {
        if (version !== undefined) {
            item[field] = version ? {...version,
                ...(item[field]?.value === version.value && {sourceRecordId: item[field].sourceRecordId})} : undefined
        }
    }
    const personal = {following, monitoring, readingSources, completedChapter, resumeChapter}
    if (Object.values(personal).some(value => value !== undefined)) {
        item.companion = {...item.companion, ...Object.fromEntries(Object.entries(personal).filter(([, value]) => value !== undefined))}
    }
    await item.save({session})
    return {type: 'tracking', id: String(item._id)}
}

async function editCollection(context, operation) {
    const {owner, session} = context
    let row, previous
    if (operation.id) {
        row = await Collection.findOne({_id: operation.id, owner}).session(session)
        if (!row) throw missing()
        previous = await Change.findOne({owner, type: 'collection', resourceId: row._id}).session(session).lean()
        if (previous.sequence !== operation.baseRevision) throw conflict(operation.id)
    } else {
        if (operation.baseRevision !== 0) invalid('baseRevision for a new collection')
        row = new Collection({owner})
    }
    if (operation.delete) {
        await row.deleteOne({session})
        await record(context, 'collection', row._id, null, previous)
    } else {
        if (operation.name !== undefined) row.name = operation.name
        if (!row.name) invalid('collection name')
        if (operation.mediaIds !== undefined) {
            const ids = new Set()
            for (const id of operation.mediaIds) {
                const media = await Catalog.byId(owner, id, session)
                if (!media) throw new ApiError(404, 'not_found', 'Collection media identity not found')
                ids.add(String(media._id))
            }
            row.mediaIds = [...ids]
        }
        await row.save({session})
        await record(context, 'collection', row._id, {name: row.name, mediaIds: row.mediaIds.map(String)}, previous)
    }
    return {type: 'collection', id: String(row._id)}
}

function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical)
    if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
    return value
}

async function mutate(owner, key, payload, mode, apply, authorize) {
    const digest = createHash('sha256').update(JSON.stringify(canonical({mode, payload}))).digest('hex')
    return transaction(owner, async context => {
        const {session} = context
        if (authorize) await authorize(session)
        const receipt = await Receipt.findOne({owner, key}).session(session).lean()
        if (receipt) {
            if (receipt.digest !== digest) throw new ApiError(409, 'idempotency_conflict', 'Idempotency key was used for a different request')
            return receipt.response
        }
        const tracking = await reconcile(context)
        const results = await apply(context, tracking)
        const updated = await reconcile(context)
        for (const result of results) {
            if (result.revision !== undefined) continue
            const change = (result.type === 'tracking' && updated.get(result.id))
                || await Change.findOne({owner, type: result.type, resourceId: result.id}).session(session).lean()
            result.revision = change.sequence
        }
        const response = {results}
        await Receipt.create([{owner, key, digest, response}], {session})
        return response
    })
}

async function importRows(owner, key, {rows, existing}) {
    return mutate(owner, key, {rows, existing}, 'import', async (context, tracking) => {
        const byMedia = new Map()
        for (const item of tracking.values()) {
            const id = item.value.media.id
            if (!byMedia.has(id)) byMedia.set(id, [])
            byMedia.get(id).push(item)
        }
        const seen = new Set()
        const results = []
        for (const [index, row] of rows.entries()) {
            try {
                const media = await Catalog.importIdentity(owner, row.media, context.session)
                const id = String(media._id)
                if (seen.has(id)) throw new ApiError(409, 'duplicate_row', 'Media identity is repeated in this batch', {mediaId: id})
                seen.add(id)
                const matches = byMedia.get(id) ?? []
                if (matches.length > 1) throw new ApiError(409, 'duplicate_tracking', 'Multiple legacy records track this identity', {
                    mediaId: id, resourceIds: matches.map(match => String(match.resourceId)),
                })
                const current = matches[0]
                const skip = current && existing === 'skip' && row.baseRevision === 0
                if (!skip) checkLegacyTrackingWrite(current, row.baseRevision)
                const result = skip
                    ? {type: 'tracking', id: String(current.resourceId), revision: current.sequence, skipped: true}
                    : await editTracking(context, row, current, await Catalog.serialize(media, context.session))
                results.push({...result, row: index})
            } catch (error) {
                if (error instanceof ApiError) error.details = {...error.details, row: index}
                throw error
            }
        }
        return results
    })
}

async function changeResource(owner, role, key, operation) {
    return mutate(owner, key, operation, 'mutation', async (context, tracking) => {
        if (operation.type === 'identity') {
            const media = await Catalog.saveIdentity(owner, role, operation.media, operation.baseRevision, context.session)
            return [{type: 'identity', id: String(media._id), revision: media.identityRevision}]
        }
        if (operation.type === 'collection') return [await editCollection(context, operation)]
        const current = tracking.get(operation.id)
        if (!current) {
            const deleted = await Change.exists({owner, type: 'tracking', resourceId: operation.id, deleted: true}).session(context.session)
            throw deleted ? conflict(operation.id) : missing()
        }
        checkLegacyTrackingWrite(current, operation.baseRevision)
        return [await linkTracking(context, operation, current, tracking)]
    })
}

async function linkTracking(context, operation, current, tracking, attachRecovery) {
    if (!operation.mediaId) return editTracking(context, operation, current)
    if (current.sequence !== operation.baseRevision) throw conflict(operation.id)
    const target = await Catalog.byId(context.owner, operation.mediaId, context.session)
    if (!target) throw missing()
    const media = await Catalog.serialize(target, context.session)
    const duplicates = [...tracking.values()].filter(entry => entry.value.media.id === media.id && String(entry.resourceId) !== operation.id)
    if (attachRecovery && duplicates.length < 2) await attachRecovery(media, duplicates[0])
    if (duplicates.length === 1 && attachRecovery) {
        await editTracking(context, {...operation, delete:true}, current)
        return {type:'tracking',id:String(duplicates[0].resourceId),revision:duplicates[0].sequence}
    }
    if (duplicates.length) throw new ApiError(409, 'duplicate_tracking', 'The target identity is already tracked', {
        mediaId: media.id, resourceIds: [...duplicates.map(entry => String(entry.resourceId)), operation.id],
    })
    return editTracking(context, operation, current, media)
}

const browserFilter = (owner, device) => ({
    _id: device.id, owner, clientId: 'omnilist-browser', state: 'active', sessionVersion: device.sessionVersion,
    expiresAt: {$gt: new Date()},
})
const browserDenied = () => new ApiError(403, 'invalid_session', 'An active OmniList Browser session is required')
async function fenceReadingDevice(owner, device, session) {
    const active = await Device.updateOne(browserFilter(owner,device),{$inc:{resumeWriteFence:1}},{session})
    if (!active.matchedCount) throw browserDenied()
}

async function runReadingCapture(owner, device, apply) {
    return transaction(owner, async context => {
        await fenceReadingDevice(owner, device, context.session)
        const tracking = await reconcile(context)
        return apply({context, tracking, editTracking, linkTracking})
    })
}

function runMaintainerReadingReview(owner, apply) {
    return transaction(owner, async context => {
        const tracking = await reconcile(context)
        const result = await apply({context, tracking, linkTracking})
        await reconcile(context)
        return result
    })
}

async function readInventory(owner, id, device) {
    if (!await Device.exists(browserFilter(owner,device))) throw browserDenied()
    if (!await Item.exists({_id:id,user:owner,mediaType:{$in:readingKinds}})) throw missing()
    const rows = await ReadingRecovery.find({owner,trackingId:id}).sort('sourceKey').lean()
    if (!rows.length) throw missing()
    return rows.map(row => ({sourceKey:row.sourceKey,...row.capture,...(row.retained && {retained:row.retained})}))
}

function inventoryProgress(capture) {
    return {status:'planning',...(capture.resumeChapter && {resumeChapter:capture.resumeChapter})}
}

async function saveInventory(owner,key,rows,device) {
    return mutate(owner,key,rows,'reading-inventory',async (context,tracking) => {
        const {session} = context
        const byMedia = new Map()
        for (const current of tracking.values()) {
            const matches = byMedia.get(current.value.media.id) ?? []
            matches.push({type:'tracking',id:String(current.resourceId),revision:current.sequence})
            byMedia.set(current.value.media.id,matches)
        }
        const results = []
        for (const {sourceKey,mediaId,resolution,capture,personal} of rows) {
            const stored = await ReadingRecovery.findOne({owner,sourceKey}).session(session).lean()
            if (stored) {
                const current = tracking.get(String(stored.trackingId))
                if (!current || mediaId && current.value.media.id !== mediaId || !isDeepStrictEqual(stored.capture,capture)) {
                    throw new ApiError(409,'reading_inventory_changed','Review the existing recovery record before changing it')
                }
                results.push({type:'tracking',id:String(stored.trackingId),sourceKey,skipped:true})
                continue
            }
            const entity = resolution ? await ReadingResolution.resolveForSave(owner,device,sourceKey,resolution,session) :
                mediaId ? await Catalog.byId(null,mediaId,session) : await Catalog.importIdentity(owner,{kind:'MANGA',title:capture.title,localKey:'browser-inventory:'+sourceKey},session)
            if (!entity || !readingKinds.includes(entity.kind)) throw missing()
            const media = await Catalog.serialize(entity,session)
            const matches = byMedia.get(media.id) ?? []
            if (matches.length > 1) throw new ApiError(409,'duplicate_tracking','Review duplicate Website entries before importing reading recovery')
            let result = matches[0]
            if (!result) {
                result = await editTracking(context,{baseRevision:0,patch:{...inventoryProgress(capture),...personal}},null,media)
                byMedia.set(media.id,[result])
            }
            await ReadingRecovery.create([{owner,sourceKey,trackingId:result.id,capture}],{session})
            results.push({...result,sourceKey})
        }
        return results
    },session => fenceReadingDevice(owner,device,session))
}

async function inventoryPlaceholder(owner, trackingId, mediaId, session) {
    const placeholder = await Entity.findOne({_id:mediaId,provisionalOwner:owner,mergedInto:null}).select('localKey').session(session).lean()
    const sourceKey = /^browser-inventory:([a-f\d]{64})$/.exec(placeholder?.localKey ?? '')?.[1]
    if (!sourceKey) throw missing()
    const recovery = await ReadingRecovery.findOne({owner,trackingId,sourceKey}).select('enrichment').session(session).lean()
    if (!recovery) throw missing()
    return recovery
}

async function readInventoryEnrichment(owner,id,device) {
    if (!await Device.exists(browserFilter(owner,device))) throw browserDenied()
    const current = await Change.findOne({owner,type:'tracking',resourceId:id,deleted:false}).session(null).lean()
    if (!current) throw missing()
    const {enrichment:job} = await inventoryPlaceholder(owner,id,current.value.media.id,null)
    const view = {state:job?.state ?? 'idle',baseRevision:current.sequence,
        ...(job?.stagedAt && {staged:true,reviewVersion:job.reviewVersion})}
    if (!job?.input) return view
    view.terms = Enrichment.publicInput(job.input)
    if (job.state !== 'review') return view
    const candidates = []
    for (const choice of Enrichment.savedChoices(job)) {
        const proposal = await currentEnrichmentChoice(choice,job,null)
        if (!proposal) return {...view,state:'stale'}
        const target = await Change.findOne({owner,type:'tracking',deleted:false,'value.media.id':proposal.id}).select('sequence').lean()
        candidates.push({...proposal,targetRevision:target?.sequence ?? 0})
    }
    if (!job.reviewVersion || !candidates.length) return {...view,state:'stale'}
    return {...view,reviewVersion:job.reviewVersion,...(candidates.length === 1 ?
        {proposal:candidates[0],targetRevision:candidates[0].targetRevision} : {candidates})}
}

async function currentEnrichmentChoice(choice,job,session) {
    if (!choice) return null
    const target = await Catalog.byId(null,choice.target,session)
    const proposal = target && Enrichment.proposal(await Catalog.serialize(target,session),job.stagedAt ? 'visual' : job.input.kind)
    return proposal?.id === String(choice.target) && proposal.revision === choice.identityRevision ? proposal : null
}

const stagedReviews = owner => ({owner,'enrichment.state':'review','enrichment.stagedAt':{$exists:true}})
async function listInventoryEnrichment(owner,device) {
    if (!await Device.exists(browserFilter(owner,device))) throw browserDenied()
    const rows = await ReadingRecovery.find(stagedReviews(owner)).select('trackingId').sort({'enrichment.stagedAt':1,_id:1})
        .limit(Enrichment.maxStaged).lean()
    return rows.map(row=>String(row.trackingId))
}

async function changeInventoryEnrichment(owner,key,input,device) {
    return mutate(owner,key,input,'reading-enrichment',async (context,tracking) => {
        const {session} = context
        const current = tracking.get(input.id)
        if (!current) throw missing()
        const recovery = await inventoryPlaceholder(owner,input.id,current.value.media.id,session)
        const saved = recovery.enrichment ?? {}
        const rejected = saved.rejected ?? []
        const update = values => ReadingRecovery.updateOne({_id:recovery._id,owner},{$set:values},{session})
        const result = {type:'tracking',id:input.id,revision:current.sequence}
        if (input.action === 'stage') {
            if (saved.input) return [{...result,skipped:true}]
            if (current.sequence !== input.baseRevision) throw conflict(input.id)
            if (await ReadingRecovery.countDocuments(stagedReviews(owner)).session(session) >= Enrichment.maxStaged) {
                throw new ApiError(409,'enrichment_queue_full','Review the current edition queue before adding more')
            }
            const supported = new Set()
            for (const title of [input.terms.title,...input.terms.aliases]) {
                const {matches,truncated} = await Catalog.matchPublicReading(title,session)
                if (!truncated) for (const media of matches) supported.add(media.id)
            }
            const choices = []
            for (const target of input.targets) {
                if (!supported.has(target)) throw conflict(input.id)
                const entity = await Catalog.byId(null,target,session)
                const candidate = entity && Enrichment.proposal(await Catalog.serialize(entity,session),'visual')
                if (candidate?.id !== target || Enrichment.keysFor(candidate).some(key=>rejected.includes(key))) throw conflict(input.id)
                choices.push(Enrichment.choiceFor(candidate))
            }
            await update({enrichment:{state:'review',input:input.terms,rejected,choices,stagedAt:new Date(),reviewVersion:randomUUID()}})
        } else if (input.action === 'queue') {
            if (saved.stagedAt) throw conflict(input.id)
            if (saved.input && isDeepStrictEqual(Enrichment.publicInput(saved.input),input.terms)) return [result]
            await update({enrichment:{state:'queued',input:input.terms,rejected}})
        } else if (input.action === 'lookup') {
            if (!saved.input) throw new ApiError(409,'enrichment_consent_required','Confirm the public search fields first')
            if (saved.stagedAt) throw conflict(input.id)
            const match = await Enrichment.resolve(saved.input,rejected,session)
            await update({enrichment:{input:Enrichment.publicInput(saved.input),rejected,...match,
                ...(match.state === 'review' && {reviewVersion:randomUUID()})}})
        } else if (input.action === 'keep') {
            if (current.sequence !== input.baseRevision || !saved.stagedAt || saved.state !== 'review' ||
                saved.reviewVersion !== input.reviewVersion) throw conflict(input.id)
            await update({enrichment:{state:'kept',input:Enrichment.publicInput(saved.input),rejected,stagedAt:saved.stagedAt}})
        } else {
            if (current.sequence !== input.baseRevision) throw conflict(input.id)
            if (saved.state !== 'review' || saved.reviewVersion !== input.reviewVersion) throw conflict(input.id)
            const choices = Enrichment.savedChoices(saved)
            const choice = choices.find(choice=>String(choice.target) === input.target)
            const proposal = await currentEnrichmentChoice(choice,saved,session)
            if (!proposal || proposal.revision !== input.identityRevision) throw conflict(input.id)
            if (input.action === 'reject') {
                const updated = [...new Set([...rejected,...Enrichment.keysFor(proposal)])]
                if (updated.length > 128) throw new ApiError(409,'enrichment_review_limit','The private rejection list is full')
                const remaining = choices.filter(choice=>String(choice.target) !== input.target)
                await update({enrichment:{state:remaining.length ? 'review' : 'rejected',input:Enrichment.publicInput(saved.input),rejected:updated,
                    ...(saved.stagedAt && {stagedAt:saved.stagedAt}),
                    ...(remaining.length && {choices:remaining,reviewVersion:randomUUID()})}})
            } else {
                const linked = await linkTracking(context,{id:input.id,mediaId:input.target,baseRevision:input.baseRevision,patch:{}},
                    current,tracking,async (media,duplicate) => {
                        if (media.provisional || media.id !== proposal.id || (duplicate?.sequence ?? 0) !== input.targetRevision) throw conflict(input.id)
                        const values = {enrichment:{state:'accepted',rejected,target:media.id}}
                        const aliases = input.keepAliases ? saved.input.aliases ?? [] : []
                        const original = await Item.findOne({_id:input.id,user:owner}).select('+privateExactResume').session(session).lean()
                        if (duplicate) {
                            if (await ReadingRecovery.countDocuments({owner,trackingId:input.id}).session(session) !== 1) throw conflict(input.id)
                            values.trackingId = duplicate.resourceId
                            const {media:previousMedia,...reading} = current.value
                            values.retained = {...reading,...(original?.privateExactResume?.resume && {exactResume:original.privateExactResume.resume})}
                        } else if (original?.privateExactResume?.resume) values.retained = {exactResume:original.privateExactResume.resume}
                        if (aliases.length) values.retained = {...values.retained,aliases}
                        await update(values)
                    })
                return [linked]
            }
        }
        return [result]
    },session => fenceReadingDevice(owner,device,session))
}

async function saveReviewedReading(owner, key, operation, device) {
    const {media, patch, resume} = operation
    if (!media.id && !readingKinds.includes(media.kind)) invalid('reading kind')
    const response = await mutate(owner,key,operation,'reviewed-reading-save',async (context, tracking) => {
        const {session} = context
        let edition
        if (media.id) {
            const publicMedia = await Catalog.byId(null,media.id,session)
            if (!publicMedia) throw missing()
            edition = await Catalog.serialize(publicMedia,session)
            if (resume.source.pattern !== 'viz-shonen-jump' || !edition.externalRefs.some(ref =>
                ref.provider === 'VIZ' && ref.externalId === resume.source.series && ref.domain === 'MANGA')) {
                invalid('verified reader edition')
            }
        } else {
            edition = await Catalog.serialize(await Catalog.importIdentity(owner,media,session),session)
        }
        if (!readingKinds.includes(edition.kind)) invalid('reading kind')
        const matches = [...tracking.values()].filter(item => item.value.media.id === edition.id)
        if (matches.length > 1) throw new ApiError(409,'duplicate_tracking','Resolve duplicate website entries before saving a reader link')
        const current = matches[0]
        if (current && current.value.resumeChapter !== resume.chapter) {
            throw new ApiError(409,'resume_chapter_changed','This title is already tracked at a different resume chapter. Review website progress first.')
        }
        const result = current ? {type:'tracking',id:String(current.resourceId),revision:current.sequence} :
            await editTracking(context,{baseRevision:0,patch},null,edition)
        const item = await Item.findOne({_id:result.id,user:owner}).select('+privateExactResume').session(session).lean()
        const previous = item.privateExactResume
        if (previous?.resume && !previous.stale && !isDeepStrictEqual(previous.resume,resume)) {
            throw new ApiError(409,'source_revision_conflict','A different reader link is already saved. Review replacement from the linked title.')
        }
        if (!previous?.resume || previous.stale) await Item.updateOne({_id:result.id,user:owner},{$set:{privateExactResume:{
            revision:(previous?.revision ?? 0)+1,resume,mediaId:edition.id,
            completedChapter:current ? current.value.completedChapter : patch.completedChapter ?? null,
            progress:current?.value.progress ?? null,
        }}},{session})
        return [{...result,mediaId:edition.id}]
    }, session => fenceReadingDevice(owner,device,session))
    return response.results[0]
}

async function readExactResume(owner, id, device) {
    const item = await Item.findOne({_id:id, user:owner, mediaType:{$in:readingKinds}}).select('+privateExactResume +companion +mediaIdentityId').lean()
    if (!await Device.exists(browserFilter(owner,device))) throw browserDenied()
    if (!item) throw missing()
    const state = item.privateExactResume ?? {}
    const sourceRevision = state.revision ?? 0
    if (!state.resume) return {state:'unmatched',sourceRevision,resume:null}
    const stale = state.stale || state.mediaId !== String(item.catalogEntityId ?? item.mediaIdentityId) ||
        state.resume.chapter !== (item.companion?.resumeChapter ?? null) ||
        state.completedChapter !== (item.companion?.completedChapter ?? null) ||
        state.progress !== (item.progress >= 0 ? item.progress : null)
    return stale ? {state:'stale',sourceRevision,resume:null} : {state:'exact',sourceRevision,resume:state.resume}
}

async function saveExactResume(owner, key, operation, device) {
    const {id, baseRevision, sourceRevision, resume} = operation
    const response = await mutate(owner,key,operation,'exact-reading-resume',async (context, tracking) => {
        const {session} = context
        const current = tracking.get(id)
        if (!current || !readingKinds.includes(current.value.media.kind)) throw missing()
        if (current.sequence !== baseRevision) throw conflict(id)
        if (resume && resume.chapter !== current.value.resumeChapter) {
            throw new ApiError(409,'resume_chapter_changed','The reader URL does not match saved resume progress')
        }
        const item = await Item.findOne({_id:id,user:owner}).select('+privateExactResume +mediaIdentityId').session(session).lean()
        if (!item) throw missing()
        if ((item.privateExactResume?.revision ?? 0) !== sourceRevision) {
            throw new ApiError(409,'source_revision_conflict','The saved reader source has changed')
        }
        const revision = sourceRevision + 1
        await Item.updateOne({_id:id,user:owner},{$set:{privateExactResume:{
            revision, ...(resume && {resume, mediaId:current.value.media.id, completedChapter:current.value.completedChapter,
                progress:current.value.progress}),
        }}},{session})
        // Idempotency receipts must never retain a raw URL, chapter, or source recipe.
        return [{type:'tracking',id,revision:current.sequence,sourceRevision:revision}]
    }, session => fenceReadingDevice(owner,device,session))
    return response.results[0]
}

async function sync(owner, after, limit) {
    return transaction(owner, async context => {
        await reconcile(context)
        if (after > context.sequence) throw new ApiError(409, 'cursor_reset', 'Cursor is ahead of this account. Start a fresh sync.')
        const rows = await Change.find({owner, sequence: {$gt: after}}).sort('sequence').limit(limit + 1).session(context.session).lean()
        const hasMore = rows.length > limit
        const changes = rows.slice(0, limit).map(serialize)
        return {changes, cursor: hasMore ? changes.at(-1).revision : context.sequence, hasMore}
    })
}

async function exportAccount(owner) {
    return transaction(owner, async context => {
        await reconcile(context)
        const {session} = context
        const live = await Change.find({owner, deleted: false}).sort('sequence').session(session).lean()
        const tracking = live.filter(entry => entry.type === 'tracking').map(serialize)
        const collections = live.filter(entry => entry.type === 'collection').map(serialize)
        const privateIds = await Entity.find({provisionalOwner: owner, mergedInto: null}).select('_id').session(session).lean()
        const ids = new Set([...privateIds.map(row => String(row._id)), ...tracking.map(entry => entry.value.media.id),
            ...collections.flatMap(entry => entry.value.mediaIds)])
        const media = await Entity.find({_id: {$in: [...ids]}, provisionalOwner: {$in: [owner, null]}, mergedInto: null})
            .sort('_id').session(session).lean()
        const identities = [...(await Catalog.describeAll(media, session)).values()]
        return {format: 'omnilist-companion', version: 1, exportedAt: new Date().toISOString(),
            cursor: context.sequence, tracking, collections, identities}
    })
}

module.exports = {readInventory,saveInventory,readInventoryEnrichment,changeInventoryEnrichment,listInventoryEnrichment,readExactResume,saveExactResume,saveReviewedReading,importRows,changeResource,sync,exportAccount,runReadingCapture,runMaintainerReadingReview}
