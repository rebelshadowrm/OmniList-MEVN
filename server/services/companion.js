const mongoose = require('mongoose')
const {createHash, randomUUID} = require('node:crypto')
const {isDeepStrictEqual} = require('node:util')
const Catalog = require('./companionCatalog')
const InstalledPages = require('./installedPageEnrichment')
const {gameEvidenceProjection,gamePagePatch,syntheticGameTitle,verifiedGameSource} = require('./gamePageDetails')
const {trackingDelta} = require('./companionDelta')
const {queueVndb,initialLookup} = require('./gamePageLookup')
const Enrichment = require('./readingEnrichment')
const ReadingResolution = require('./readingResolution')
const {saveObservations} = require('./readingObservations')
const {exactResume} = require('./readingPlaces')
const {readerSource,catalogUrl,sourceForWork} = require('../utils/readerLocation')
const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const Item = require('../models/mediaListItem')
const Device = require('../models/companionDevice')
const MaintainerReview = require('../models/readingMaintainerReview')
const {Account, Change, Receipt, Collection, GameHistory, GameSourceClaim, ReadingObservation, ReadingRecovery, Reference} = require('../models/companion')
const {materializeSource, fetchSource, enabledGameProviders, readGameEvidence, snapshotPatch} = require('./gameCatalog')
const {archiveGamePreviews} = require('./pageArtwork')
const {sourceIdentity} = require('../utils/gameInput')
const {canonicalEntityRef} = require('../utils/entityRef')
const {defaults} = require('../utils/listTransferFormats')
const {ApiError, invalid, gameKinds, readingKinds} = require('../utils/companionInput')
const {validateSeriesObservation} = require('../utils/readingBatchInput')
const {splitBoundary, listProgress} = require('../utils/readingPosition')
const {publicText} = require('../utils/readingTitle')

const selected = '+mediaIdentityId +companion +companionPrivate +playedVersion +installedVersion +savedVersion +notes +personalTags +progressVolumes'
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
    const progress = listProgress(item)
    return {
        media, status: item.status ?? 'planning',
        rating: item.rating >= 0 ? item.rating : null,
        progress: progress >= 0 ? progress : null,
        ...(item.progressVolumes >= 0 && {progressVolumes: item.progressVolumes}),
        progressTotal: (item.progressTotal ?? item.totalEpisodes) >= 0 ? (item.progressTotal ?? item.totalEpisodes) : null,
        progressUnit: item.progressUnit ?? (defaults[item.mediaType]?.[1] ?? 'episodes'),
        completedChapter: personal.completedChapter ?? null, resumeChapter: personal.resumeChapter ?? null,
        ...(personal.gamePart && {gamePart:personal.gamePart}),
        lastPlayedVersion: versionValue(item.playedVersion),
        ...(item.savedVersion?.value && {lastSavedVersion: versionValue(item.savedVersion)}),
        following: personal.following ?? false,
        monitoring: personal.monitoring ?? null,
        ...(!item.catalogEntityId && item.companionPrivate !== true && {legacy: true}),
        readingSources: (personal.readingSources ?? []).filter(source=>!catalogUrl(source.url)),
        visibility:item.companionPrivate ? 'private' : 'public',
        notes: item.notes || null, personalTags: item.personalTags ?? [],
        installedVersion: versionValue(item.installedVersion),
    }
}

async function record(context, type, resourceId, value, previous, force = false) {
    const deleted = value === null
    if (!force && previous && previous.deleted === deleted && isDeepStrictEqual(previous.value, value)) return previous
    const change = {sequence: ++context.sequence, deleted, value}
    return Change.findOneAndUpdate({owner: context.owner, type, resourceId}, {$set: change},
        {upsert: true, new: true, session: context.session}).lean()
}

async function saveTrackingBinding(context, item, media, force = false) {
    const {owner, session} = context
    const identity = await Catalog.serialize(media, session)
    const value = trackingValue(item, identity)
    const previous = await Change.findOne({owner, type:'tracking', resourceId:item._id}).session(session).lean()
    const change = await record(context, 'tracking', item._id, value, previous, force)
    return savedBinding(value, String(item._id), change.sequence)
}

function savedBinding(value, trackingId, trackingRevision) {
    const {media,status,visibility,rating,progress,progressTotal,progressUnit,completedChapter,resumeChapter,
        installedVersion,lastPlayedVersion,lastSavedVersion,following,notes} = value
    return {mediaId:media.id, mediaRevision:media.revision, trackingId,trackingRevision,
        workState:media.workState ?? (media.provisional ? 'details-under-review' : 'identified'),
        providerRefs:media.externalRefs,
        tracking:{status:status === 'paused' ? 'on-hold' : status,visibility,rating,progress,progressTotal,progressUnit,
            completedChapter,resumeChapter,following,notes,
            ...(gameKinds.includes(media.kind) && {installedVersion,lastPlayedVersion,...(value.gamePart && {gamePart:value.gamePart}),...(lastSavedVersion && {lastSavedVersion})})}}
}

function saveWebsiteTracking(owner, save) {
    return transaction(owner, async context => {
        const {item, media, created} = await save(context.session)
        return {item, created, binding:await saveTrackingBinding(context, item, media)}
    })
}

async function workTracking(owner, workId, write, {game = false, keepExisting = false} = {}) {
    return transaction(owner, async context => {
        const {session} = context
        const entity = await Catalog.byId(null, workId, session)
        if (!entity || gameKinds.includes(entity.kind ?? 'GAME') !== game) throw missing()
        const media = await Catalog.serialize(entity, session)
        const selectors = [{catalogEntityId:media.id},{mediaIdentityId:media.id}]
        if (!game) for (const ref of media.externalRefs) {
            const source = canonicalEntityRef(ref)
            selectors.push({'entityRef.key':source.key},{source:source.provider,mediaType:source.domain,externalId:source.externalId})
            if (source.provider === 'ANILIST' && source.domain === 'ANIME' && /^[1-9][0-9]{0,14}$/.test(source.externalId)) {
                selectors.push({animeId:Number(source.externalId),mediaType:{$in:['ANIME',null]},source:{$in:['ANILIST',null]}})
            }
        }
        const matching = await Item.find({user:owner,$or:selectors}).select(selected).limit(2).session(session).lean()
        if (matching.length > 1) throw new ApiError(409,'duplicate_tracking','Reconcile both personal entries before editing.')
        let [item] = matching
        if (item?.catalogEntityId && String(item.catalogEntityId) !== media.id) {
            throw new ApiError(409,'identity_conflict','This tracking row already belongs to another work.')
        }
        if (!write || keepExisting && item) return item ? saveTrackingBinding(context, item, entity) : null
        await Catalog.fenceSharedWork(media.id, session)
        const binding = item && await saveTrackingBinding(context, item, entity)
        const current = item && await Change.findOne({owner,type:'tracking', resourceId:item._id}).session(session).lean()
        if ((binding?.trackingRevision ?? 0) !== write.baseRevision) throw conflict(binding?.trackingId)
        if (write.delete) {
            if (!current || current.deleted) throw missing()
            await editTracking(context, write, current)
            await record(context, 'tracking', item._id, null, current)
            return null
        }
        if (item && !item.catalogEntityId) await Item.updateOne({_id:item._id,user:owner},
            {$set:{catalogEntityId:media.id,mediaIdentityId:media.id}},{session})
        if (!game) await require('./pageArchive').queueWork(media,session)
        const entry = game && !current ? {...write,patch:{visibility:'public',...write.patch}} : write
        const next = await editTracking(context, entry, current, media, {publicTracking:true})
        item = await Item.findOne({_id:next.id, user:owner}).select(selected).session(session).lean()
        return saveTrackingBinding(context, item, entity)
    })
}

async function redirectCollections(sourceId, targetId, session) {
    const rows = await Collection.find({mediaIds:sourceId}).limit(501).session(session).lean()
    if (rows.length > 500) throw new ApiError(409,'merge_requires_batch','Too many collections for a single review transaction.')
    for (const entry of rows) {
        const owner = entry.owner
        const mediaIds = [...new Set(entry.mediaIds.map(id => String(id) === String(sourceId) ? String(targetId) : String(id)))]
        await Collection.updateOne({_id:entry._id,owner},{$set:{mediaIds}},{session})
        const account = await Account.findOneAndUpdate({_id:owner},{$inc:{sequence:1,fence:1}},{new:true,upsert:true,session}).lean()
        await record({owner,session,sequence:account.sequence - 1},'collection',entry._id,{name:entry.name,mediaIds})
    }
}

async function reconcile(context, selection, delta) {
    const {owner, session} = context
    const scope = delta ? {_id:{$in:delta.pending}} : selection
    const items = delta && !delta.pending.length ? [] :
        await Item.find({user:owner,...scope}).select(selected).sort('_id').session(session).lean()
    if (selection && !items.length) return new Map()
    const changes = scope && !items.length ? [] : await Change.find({owner, type:'tracking', deleted:false,
        ...(scope && {resourceId:{$in:items.map(item => item._id)}})}).session(session).lean()
    const previous = new Map(changes.map(change => [String(change.resourceId), change]))
    const projected = new Map()
    const ids = [...new Set(items.map(item => item.catalogEntityId ?? item.mediaIdentityId).filter(Boolean).map(String))]
    const known = ids.length ? await Entity.find({_id: {$in: ids}, provisionalOwner: {$in: [owner, null]}, mergedInto: null})
        .select('+workIntakeKey').session(session).lean() : []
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
    const privateMedia = selection ? [] :
        await Entity.find({provisionalOwner: owner, mergedInto: null}).sort('_id').session(session).lean()
    for (const media of privateMedia) identities.set(String(media._id), media)
    const catalog = await Catalog.describeAll([...identities.values()], session)
    for (const item of items) {
        const id = String(item._id)
        projected.set(id, await record(context, 'tracking', item._id, trackingValue(item, catalog.get(itemMedia.get(id))), previous.get(id)))
        previous.delete(id)
    }
    // A scoped read cannot infer deletion. A delta has separately checked
    // every live tracking ID against this owner's list in the same snapshot.
    if (selection) return projected
    for (const entry of delta?.removed ?? previous.values()) await record(context, 'tracking', entry.resourceId, null, entry)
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

async function refreshChanges(context) {
    const delta = await trackingDelta(context)
    if (delta.positions.length) {
        // The delta checked all other fields against the same transaction
        // snapshot. Refresh only the derived position, with one revision per
        // entry, so a legacy shelf doesn't require hundreds of round trips.
        const writes = delta.positions.map(({id,progress})=>({updateOne:{
            filter:{owner:context.owner,type:'tracking',resourceId:id,deleted:false},
            update:{$set:{'value.progress':progress,sequence:++context.sequence}},
        }}))
        const result = await Change.bulkWrite(writes,{session:context.session})
        if (result.matchedCount !== writes.length) throw new Error('Tracking projection changed during sync')
    }
    return reconcile(context, undefined, delta)
}

// Mutations need specific records and duplicate checks, not all personal
// fields for every title. Keep both lookups inside the transaction.
function activeTracking({owner,session}) {
    const live = {owner,type:'tracking',deleted:false}
    return {
        get: resourceId => Change.findOne({...live,resourceId}).session(session).lean(),
        byMedia: (...ids) => Change.find({...live,'value.media.id':{$in:ids.filter(Boolean)}}).session(session).lean(),
    }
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

async function editTracking(context, entry, current, media, {publicTracking = Boolean(media && !media.provisional), refreshIdentity = false, gameIntake} = {}) {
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
        : new Item({...listShape(media), user: owner, mediaIdentityId: media.id, companionPrivate: !publicTracking,
            ...(publicTracking && {catalogEntityId:media.id})})
    if (!item) throw missing()
    // A user can explicitly save Planning while it is already the default.
    // That choice may not change the sync revision. Fence it inside the
    // transaction as well as in the Desktop coverage response.
    if (current && entry.trackingId && entry.media?.id && publicTracking &&
        item.companion?.statusChosen && item.status === 'planning' && entry.patch.status === 'playing') {
        throw conflict(String(current.resourceId))
    }
    if (current && (media && current.value.media.id !== media.id ||
        ['completedChapter','resumeChapter','progress'].some(field =>
            Object.hasOwn(entry.patch,field) && entry.patch[field] !== current.value[field]))) {
        await Item.updateOne({_id:item._id,user:owner,'privateExactResume.resume':{$exists:true}},
            {$set:{'privateExactResume.stale':true}},{session})
    }
    if (current && media && (refreshIdentity || current.value.media.id !== media.id)) {
        // A reviewed promotion is an intentional identity change. Advance only
        // sources bound to the old work, inside the same tracking transaction.
        if (current.value.media.id!==media.id && readingKinds.includes(media.kind)) {
            await ReadingRecovery.updateMany({owner,trackingId:current.resourceId,
                mediaId:{$in:[null,current.value.media.id]}},{$set:{mediaId:media.id}},{session})
        }
        const identity = listShape(media)
        if (item.catalogEntityId && !media.provisional) identity.catalogEntityId = media.id
        for (const field of ['catalogEntityId', 'mediaId', 'animeId', 'title', 'entityRef', 'source', 'mediaType', 'externalId', 'sourceId']) {
            item[field] = identity[field]
        }
        item.mediaIdentityId = media.id
        if (media.provisional) item.companionPrivate = true
    }
    const {gamePart, installedVersion, lastPlayedVersion, lastSavedVersion, visibility, following, monitoring, readingSources, completedChapter, resumeChapter, notes, ...shared} = entry.patch
    // Legacy Desktop represents both in-progress and caught-up as playing.
    if (!publicTracking && item.status === 'caught-up' && shared.status === 'playing') delete shared.status
    for (const [field, value] of Object.entries(shared)) item[field] = value ?? -1
    if (notes !== undefined) item.notes = notes ?? ''
    if (visibility !== undefined) item.companionPrivate = visibility === 'private'
    if (shared.progressVolumes !== undefined && !readingKinds.includes(item.mediaType)) invalid('progressVolumes for this media kind')
    if (shared.progressTotal !== undefined) item.totalEpisodes = shared.progressTotal ?? -1
    for (const [field, version] of [['installedVersion', installedVersion], ['playedVersion', lastPlayedVersion], ['savedVersion', lastSavedVersion]]) {
        if (version !== undefined) {
            item[field] = version ? {...version,
                ...(item[field]?.value === version.value && {sourceRecordId: item[field].sourceRecordId})} : undefined
        }
    }
    if (gamePart !== undefined && !gameKinds.includes(item.mediaType)) invalid('game part for this media kind')
    const personal = {gamePart, following, monitoring, readingSources, completedChapter, resumeChapter}
    if (item.progressUnit === 'chapters') {
        if (shared.progress !== undefined && current) personal.progressOrigin = 'manual'
        else if (resumeChapter !== undefined || completedChapter !== undefined) {
            const position = listProgress({progress:item.progress, progressUnit:item.progressUnit,
                companion:{...item.companion, ...(resumeChapter !== undefined && {resumeChapter}),
                    ...(completedChapter !== undefined && {completedChapter})}})
            if (position !== item.progress) {
                item.progress = position
                personal.progressOrigin = 'reader'
            }
        }
    }
    if (shared.rating !== undefined && item.companion?.ratingCount) personal.ratingCount = 1
    if (current && shared.status === 'planning' && current.value.status !== 'planning' &&
        gameKinds.includes(item.mediaType)) personal.statusChosen = true
    // Retain the publisher's proof only on their own tracking record. The
    // catalog and public list contain no account or installation identifier.
    if (gameIntake) item.companion = {...item.companion, gameIntake}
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

async function mutate(owner, key, payload, mode, apply, authorize, formatResults = results => results) {
    const digest = createHash('sha256').update(JSON.stringify(canonical({mode, payload}))).digest('hex')
    return transaction(owner, async context => {
        const {session} = context
        if (authorize) await authorize(session)
        const receipt = await Receipt.findOne({owner, key}).session(session).lean()
        if (receipt) {
            if (receipt.digest !== digest) throw new ApiError(409, 'idempotency_conflict', 'Idempotency key was used for a different request')
            return receipt.response
        }
        await refreshChanges(context)
        const results = await apply(context, activeTracking(context))
        const updated = await refreshChanges(context)
        for (const result of results) {
            if (result.revision !== undefined) continue
            const change = (result.type === 'tracking' && updated.get(result.id))
                || await Change.findOne({owner, type: result.type, resourceId: result.id}).session(session).lean()
            result.revision = change.sequence
        }
        const response = {results:formatResults(results)}
        await Receipt.create([{owner, key, digest, response,
            ...(context.gameEnrichments && {gameEnrichments:context.gameEnrichments}),
            ...(context.retiredGames && {retiredGames:context.retiredGames})}], {session})
        return response
    })
}

async function importRows(owner, key, {rows, existing}) {
    return mutate(owner, key, {rows, existing}, 'import', async (context, tracking) => {
        const seen = new Set()
        const results = []
        for (const [index, row] of rows.entries()) {
            try {
                const media = await Catalog.importIdentity(owner, row.media, context.session)
                const id = String(media._id)
                if (seen.has(id)) throw new ApiError(409, 'duplicate_row', 'Media identity is repeated in this batch', {mediaId: id})
                seen.add(id)
                const matches = await tracking.byMedia(id)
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

async function gameDiscovery(rows) {
    const enabled = enabledGameProviders()
    const previews = new Map()
    let remaining = 3
    for (const row of rows) {
        if (row.canonicalPage || !row.media.externalRefs?.length) continue
        const ref = row.media.externalRefs?.find(ref => enabled.has(ref.provider) && ['F95','VNDB'].includes(ref.provider))
        if (!ref || previews.has(ref.key)) continue
        const found = await Catalog.exact(null,row.media,null,true)
        if (found.length) continue
        const retained = await readGameEvidence(ref.provider,ref.externalId) ??
            await InstalledPages.currentVndbChoice(row.installedMatch,ref)
        if (retained) {
            previews.set(ref.key,{resolution:'identified',result:retained})
            continue
        }
        if (!row.allowPublicPlaceholder) continue
        if (!remaining) {
            previews.set(ref.key,{resolution:'retryable',reason:'provider-budget'})
            continue
        }
        remaining--
        try {
            const result = await fetchSource(sourceIdentity(ref.provider,ref.externalId))
            previews.set(ref.key,{resolution:'identified',result})
        } catch (error) {
            const prohibited = error.status === 401 || error.code === 'auth_required'
            previews.set(ref.key,{resolution:prohibited ? 'authentication-required' :
                error.status === 404 ? 'no-match' : 'retryable',
            reason:prohibited ? 'provider-authentication-required' : error.status === 404 ? 'provider-empty' :
                error.status === 429 ? 'rate_limited' : 'provider-unavailable',
            ...(Number.isFinite(error.retryAfter) && {retryAt:new Date(Date.now() + error.retryAfter * 1000).toISOString()})})
        }
    }
    return archiveGamePreviews(previews)
}

function combineInstalledGames(owner,device,key,body) {
    return require('./installedGameCopies').combine(owner,device,key,body,{mutate,gameIntakeKey,selected})
}

const installedKey = /^desktop-install:[a-f0-9]{64}$/
const gameIntakeKey = (owner,key) => createHash('sha256').update(JSON.stringify([owner,'game',key])).digest('hex')

// 0.4.28 stored unrecognized games as owner-only identities. Upgrade one
// revision-checked game at a time, retaining both the work and tracking IDs.
async function publishInstalledEntry(owner, row, previous, session) {
    const before = previous.value.media
    if (previous.sequence !== row.baseRevision || before.id !== row.media.id || row.media.kind !== 'GAME' ||
        before.kind !== 'GAME' || before.workState !== 'details-under-review' ||
        Object.keys(row.media).some(key => !['id','kind','developer','engine','aliases'].includes(key)) || row.history.length ||
        Object.keys(row.patch).some(key => !['visibility','status'].includes(key)) ||
        (row.patch.status && (previous.value.status !== 'planning' || row.patch.status !== 'playing'))) throw conflict(row.trackingId)
    const filter = {_id:before.id,provisionalOwner:owner,kind:'GAME',mergedInto:null,
        workState:'details-under-review',localKey:installedKey,identityRevision:before.revision}
    const original = await Entity.findOne(filter).session(session).lean()
    if (!original || original.aliases?.length || original.publication || original.snapshot || original.developer ||
        original.overrides?.description || before.externalRefs?.length) throw conflict(row.trackingId)
    const title = /^Unidentified game [a-f0-9]{8}$/i.test(original.title)
        ? 'Unidentified game' : publicText(original.title,500)
    const gameIntake = gameIntakeKey(owner,original.localKey)
    const {developer,engine,aliases} = row.media
    const entity = await Entity.findOneAndUpdate(filter,{
        $unset:{localKey:1,provisionalOwner:1}, $set:{workIntakeKey:gameIntake,title,overrides:{title},vndbLookup:queueVndb(title),
            titleKeys:Catalog.catalogTitleKeys('GAME',title,aliases),
            ...(developer && {developer}),...(engine && {gameEngine:engine}),
            ...(aliases?.length && {aliases})},
        $inc:{identityRevision:1}
    },{new:true,session}).lean()
    if (!entity) throw conflict(row.trackingId)
    return {entity,gameIntake,refreshIdentity:true,resolution:'incomplete'}
}

function reviewGameIdentity() {
    throw new ApiError(409,'identity_review_required','Review the existing page and provider identity before linking this game.')
}

// A provider-keyed intake is different from a new import. An interrupted
// lookup already saved a page and an owner-only claim. Require both proofs.
// A title, arbitrary local key or another owner's claim is insufficient.
async function fillProviderIntake({owner,session},row,page,ref,result) {
    if (page.mergedInto || page.provisionalOwner || page.kind !== 'GAME' || page.identityRevision !== 1 ||
        page.workState !== 'details-under-review' || page.snapshot || page.overrides?.description ||
        page.overrides?.title && !syntheticGameTitle(page) || row.media.externalRefs.length !== 1 ||
        ref.domain !== 'GAME' || row.media.id || row.media.kind && row.media.kind !== page.kind) reviewGameIdentity()
    const items = await Item.find({$or:[{catalogEntityId:page._id},{mediaIdentityId:page._id}]})
        .select('user catalogEntityId +mediaIdentityId +companion').limit(2).session(session).lean()
    const [item] = items
    if (items.length !== 1 || String(item.user) !== String(owner) || item.companion?.gameIntake ||
        String(item.catalogEntityId) !== String(page._id) || String(item.mediaIdentityId) !== String(page._id) ||
        row.trackingId && row.trackingId !== String(item._id)) reviewGameIdentity()
    const claims = await GameSourceClaim.find({owner,$or:[{trackingId:item._id},{key:ref.key}]})
        .limit(2).session(session).lean()
    if (claims.length !== 1 || String(claims[0].trackingId) !== String(item._id) ||
        claims[0].key !== ref.key || claims[0].provider !== ref.provider || claims[0].externalId !== ref.externalId ||
        await Source.exists({entityId:page._id}).session(session) ||
        await Reference.exists({$or:[{mediaId:page._id},{key:ref.key}]}).session(session)) reviewGameIdentity()
    const identity = sourceIdentity(ref.provider,ref.externalId)
    const [source] = await Source.create([{...identity,entityId:page._id,linkedBy:owner,
        ...snapshotPatch(result,undefined,identity)}],{session})
    const patch = gamePagePatch(page,[source],{addVn:true})
    if (syntheticGameTitle(page)) patch.$unset = {'overrides.title':1}
    const updated = await Entity.findOneAndUpdate({_id:page._id,mergedInto:null,provisionalOwner:null,
        workIntakeKey:page.workIntakeKey,identityRevision:page.identityRevision},
    {...patch,$inc:{identityRevision:1}},{new:true,runValidators:true,session}).lean()
    if (!updated) reviewGameIdentity()
    return {entity:updated,resolution:'identified'}
}

// A provider key and a Desktop intake key can describe the same work. Search
// only this owner's opposite intake path, never a different user's placeholders.
async function oppositeGame(context, row, metadata, tracking, preview, target) {
    const {owner, session} = context
    const fromInstall = !row.media.externalRefs?.length
    const normalize = s => (s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'')
    const title = normalize(metadata?.title)
    if (!title || title.startsWith('unidentifiedgame')) return
    const list = await Item.find({user:owner,mediaType:'GAME',catalogEntityId:{$ne:null},
        ...(fromInstall ? {status:'planning'} : {'companion.gameIntake':{$exists:true}})})
        .select('catalogEntityId +companion').session(session).lean()
    if (!list.length) return
    if (target && list.some(i=>String(i.catalogEntityId)===String(target._id))) return
    const works = await Entity.find({_id:{$in:list.map(i=>i.catalogEntityId)},provisionalOwner:null,
        mergedInto:null,kind:'GAME',...(!fromInstall && {workState:'details-under-review'})})
        .select('title aliases developer +workIntakeKey').session(session).lean()
    const candidates = works.filter(p=>[p.title,...(p.aliases??[]).map(a=>a.title)].some(t=>normalize(t)===title))
    if (!candidates.length) return
    const sources = await Source.find({entityId:{$in:candidates.map(p=>p._id)}})
        .select('entityId source externalId url lastSuccessAt metadata.title metadata.developer metadata.threadId metadata.threadUrl')
        .session(session).lean()
    const matches = candidates.filter(p=>{
        const attached = sources.filter(s=>String(s.entityId)===String(p._id))
        return fromInstall ? attached.some(s=>s.source==='F95' && verifiedGameSource(s)) : !attached.length
    })
    if (!matches.length) return
    const creator = normalize(metadata.developer)
    const [page] = matches
    const ambiguous = () => { throw new ApiError(409,'identity_review_required',
        'A matching game is already on My List. Compare the developer in Desktop and link the F95 ID on the installed game.') }
    if (matches.length!==1 || creator.length<3 || /^(unknown|anonymous|defaultcompany|uncredited)$/.test(creator)
        || creator!==normalize(page.developer) || title!==normalize(page.title)) ambiguous()
    if (fromInstall) return {entity:await Catalog.byId(null,page._id,session),resolution:'identified'}
    const item = list.find(i=>String(i.catalogEntityId)===String(page._id))
    if (!page.workIntakeKey || item.companion?.gameIntake!==page.workIntakeKey) ambiguous()
    const trackingId = String(item._id)
    const prior = await tracking.get(trackingId)
    if (!prior || prior.value.media.id!==String(page._id)) ambiguous()
    if (target) {
        // This provider page was archived before the planning click. The
        // intake key was checked against the owner's item above.
        return {reconcile:{previous:prior,intake:page.workIntakeKey,row:{...row,patch:{},trackingId,
            baseRevision:prior.sequence,canonicalPage:{mediaId:String(target._id)},
            installedMatch:{title:metadata.title,developer:metadata.developer,pageId:String(page._id)}}}}
    }
    return InstalledPages.enrich(context,{...row,trackingId,completeGamePage:true},prior,preview,null,true)
}

// A slug is a search hint. Only verified catalog data can add a source to
// somebody else's page. Keep sequel numbers when stripping release labels.
function slugTitle(links,id) {
    for (const link of links??[]) {
        const slug=new URL(link).pathname.split('/')[2]
        if (!slug?.endsWith('.'+id)) continue
        const name=slug.slice(0,-id.length-1).replace(/-/g,' ')
            .replace(/\s+(?:(?:ch(?:apter)?s?|week|episode|ep|season|part)\s*\d+\b|v(?:ersion)?\s*\d+\b).*$/i,'')
            .trim()
        if (/^[\p{L}\p{N} ][\p{L}\p{N} ]{1,179}$/u.test(name)) return name
    }
}

// The same work can already be in OmniList through VNDB, a manual page
// or a different user's installation. Do not fork it on a browser import.
async function matchCatalogGame({owner,session},row,ref,result) {
    const norm=s=>String(s??'').normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ')
    const metadata=result?.metadata
    const isF95=ref.provider==='F95'
    const title=norm(metadata?.title || (isF95 ? slugTitle(row.returnLinks,ref.externalId) : ''))
    if (!title || !isF95 && !metadata?.title) return
    // Search both spellings of a trailing number (3D2 / 3D 2), without
    // dropping the number, joining adjacent numbers or trusting a URL slug.
    const keys=[title]
    if (metadata?.title) {
        const numbered=title.match(/^(.*\p{L}) ?(\d+)$/u)
        if (numbered) keys.push(numbered[1]+(title.endsWith(' '+numbered[2])?'':' ')+numbered[2])
    }
    // Other listings on the same provider cannot compete for this ID.
    // Counting them before filtering blocked every import after the 21st.
    const pages=await Entity.find({kind:{$in:gameKinds},mergedInto:null,provisionalOwner:null,titleKeys:{$in:keys}})
        .select('title aliases developer +workIntakeKey').session(session).lean()
    if (!pages.length) return
    const sources=await Source.find({entityId:{$in:pages.map(p=>p._id)}})
        .select('entityId source externalId url metadata.title metadata.developer metadata.threadId metadata.threadUrl lastSuccessAt').session(session).lean()
    const creator=norm(metadata?.developer)
    const candidates=pages.filter(page=>{
        const refs=sources.filter(s=>String(s.entityId)===String(page._id))
        if (refs.some(s=>s.source===ref.provider)) return false
        const opposite=refs.filter(s=>s.source===(isF95?'VNDB':'F95') && verifiedGameSource(s))
        const existing=norm(page.developer||opposite[0]?.metadata?.developer)
        if (creator&&existing&&creator!==existing) return false
        // A spelling variant or reverse VNDB lookup needs corroboration
        // from the other connector, even if someone edited the public title.
        if (!isF95 || ![page.title,...(page.aliases??[]).map(a=>a.title)].some(t=>norm(t)===title)) {
            if (opposite.length!==1 || norm(opposite[0].metadata.developer)!==creator ||
                !keys.includes(norm(opposite[0].metadata.title))) return false
        }
        if (!creator||!existing||creator.length<3||/^(unknown|anonymous|defaultcompany|uncredited)$/.test(creator)||
            ![page.title,...(page.aliases??[]).map(a=>a.title)].some(t=>keys.includes(norm(t))) || !metadata?.title) reviewGameIdentity()
        return true
    })
    if (!candidates.length) return
    if (candidates.length!==1) reviewGameIdentity()
    const [page]=candidates
    const identity=sourceIdentity(ref.provider,ref.externalId)
    await Source.create([{...identity,entityId:page._id,linkedBy:owner,...snapshotPatch(result,undefined,identity)}],{session})
    await require('./gameCatalog').refreshGamePage(page._id,{session})
    await Entity.updateOne({_id:page._id},{$inc:{identityRevision:1}},{session})
    return {entity:await Catalog.byId(null,page._id,session),resolution:'identified'}
}

async function enrollmentIdentity(context, row, previews, previous, tracking) {
    const {owner,session} = context
    if (row.completeGamePage || row.addF95Source) {
        const [ref] = row.media.externalRefs
        return InstalledPages.enrich(context,row,previous,previews.get(ref.key),key=>gameIntakeKey(owner,key))
    }
    if (previous?.value.media.provisional && row.media.id && row.patch.visibility === 'public') {
        return publishInstalledEntry(owner,row,previous,session)
    }
    if (row.privatePage && !row.trackingId) {
        const published = await Entity.findOne({workIntakeKey:gameIntakeKey(owner,row.media.localKey),
            kind:'GAME',provisionalOwner:null}).select('_id').session(session).lean()
        const entity = published ? await Catalog.byId(null,published._id,session) :
            await Catalog.ensureInstalledGame(owner,row.media,session)
        if (!entity) throw missing()
        return {entity,resolution:entity.workState === 'details-under-review' ? 'incomplete' : 'identified'}
    }
    const matches = await Catalog.exact(null,row.media,session,true)
    const [match] = matches
    const {media} = row
    const intakeKey = gameIntakeKey(owner,media.localKey ?? (media.externalRefs ?? []).map(ref => ref.key).sort())
    const placeholder = media.externalRefs?.length && await Entity.findOne({workIntakeKey:intakeKey})
        .select('+workIntakeKey').session(session).lean()
    if (tracking && !previous && !row.baseRevision && !row.privatePage && !media.id && !placeholder) {
        if (installedKey.test(media.localKey ?? '') && !media.externalRefs?.length &&
            !await Entity.exists({workIntakeKey:intakeKey}).session(session)) {
            const reuse = await oppositeGame(context,row,media,tracking)
            if (reuse) return reuse
        } else if (media.externalRefs?.length===1 && media.externalRefs[0].provider==='F95' &&
            !media.localKey && row.patch.status==='planning' && matches.length<=1) {
            const ref = media.externalRefs[0]
            const fresh = previews.get(ref.key)
            const source = match && await Source.findOne({entityId:match._id,source:'F95',externalId:ref.externalId})
                .session(session).lean()
            const metadata = verifiedGameSource(source) ? source.metadata : fresh?.result?.metadata
            if (metadata && !(match && await Item.exists({user:owner,catalogEntityId:match._id}).session(session))) {
                const reuse = await oppositeGame(context,row,metadata,tracking,fresh,match)
                if (reuse) return reuse
            }
        }
    }
    if (matches.length === 1 && gameKinds.includes(match.kind ?? 'GAME')) {
        if (placeholder) {
            const original = placeholder.mergedInto ? await Catalog.byId(null,placeholder._id,session) : placeholder
            if (String(original?._id) !== String(match._id)) reviewGameIdentity()
        }
        const refs = (media.externalRefs ?? []).filter(r=>['F95','VNDB'].includes(r.provider))
        let linked = false
        if (refs.length || match.workState === 'details-under-review') {
            const providers = await Source.aggregate([
                {$match:{entityId:match._id,...(refs.length && {$or:refs.map(r=>({source:r.provider,externalId:r.externalId}))})}},
                {$project:{verified:gameEvidenceProjection().title}},
                {$match:{verified:true}},{$limit:1},
            ]).session(session)
            linked = providers.length > 0
        }
        return {entity:match,resolution:linked || !refs.length && match.workState !== 'details-under-review'
            ? 'identified' : 'incomplete'}
    }
    const [ref] = media.externalRefs ?? []
    const preview = media.externalRefs?.map(ref => previews.get(ref.key)).find(value => value?.resolution === 'identified')
    const discoveredRef = media.externalRefs?.find(ref => previews.get(ref.key) === preview)
    if (!matches.length && !placeholder && media.externalRefs?.length===1 &&
        (ref.provider==='F95' && row.patch.status==='planning' || ref.provider==='VNDB' && preview?.result) &&
        tracking && !previous && row.patch.visibility!=='private') {
        const reuse=await matchCatalogGame(context,row,ref,preview?.result)
        if (reuse) return reuse
    }
    if (matches.length === 0 && preview?.result && discoveredRef) {
        if (placeholder) return fillProviderIntake(context,row,placeholder,discoveredRef,preview.result)
        const id = await materializeSource(sourceIdentity(discoveredRef.provider,discoveredRef.externalId), preview.result, owner,
            {session,title:media.title})
        return {entity:await Catalog.byId(null,id,session), resolution:'identified'}
    }
    if (!row.allowPublicPlaceholder) throw new ApiError(409,'identity_review_required','Select an existing game or explicitly save a public placeholder.')
    if (ref?.provider==='F95' && media.externalRefs.length===1 && tracking && !previous && row.patch.status==='planning' && row.patch.visibility!=='private') {
        if (matches.length || placeholder) reviewGameIdentity()
        // A missing provider response must not mint an owner-specific identity.
        const identity=sourceIdentity('F95',ref.externalId)
        const id=await materializeSource(identity,null,owner,{session,title:slugTitle(row.returnLinks,ref.externalId)||'F95 '+ref.externalId})
        const source=await Source.findOne({entityId:id,source:'F95',externalId:ref.externalId}).session(session)
        await require('./gameRefreshQueue').enqueueRefresh(source,false,{session})
        return {entity:await Catalog.byId(null,id,session),resolution:'incomplete'}
    }
    const desktop = media.kind === 'GAME' && installedKey.test(media.localKey ?? '') && !ref
    const entity = await Catalog.ensureSharedPlaceholder(media,intakeKey,session,
        desktop ? await initialLookup(media,session) : undefined)
    if (desktop || media.kind === 'GAME' && !ref && /^website:[a-f0-9-]{36}$/i.test(media.localKey ?? '')) {
        return {entity,gameIntake:intakeKey,resolution:entity.workState === 'details-under-review' ? 'incomplete' : 'identified'}
    }
    if (matches.length > 1) return {entity,resolution:'ambiguous',reason:'identity-conflict',candidateCount:matches.length}
    const provider = ref && previews.get(ref.key)
    return {entity,resolution:provider?.resolution ?? 'not-searched',reason:provider?.reason ?? 'providers-not-configured',
        ...(provider?.retryAt && {retryAt:provider.retryAt})}
}

async function saveGameHistory(owner, trackingId, events, session) {
    for (const event of events) {
        const filter = {owner,trackingId,eventKey:event.eventKey}
        const existing = await GameHistory.findOne(filter).select('event').session(session).lean()
        if (existing && !isDeepStrictEqual(existing.event,event)) throw new ApiError(409,'history_conflict','A history event key is already attached to different evidence.')
        if (!existing) await GameHistory.create([{...filter,event}],{session})
    }
}

async function saveGameSourceClaims(owner, trackingId, refs, session) {
    const claims = new Map((refs ?? []).filter(ref => ref.domain === 'GAME' &&
        ['F95','VNDB','STEAM','IGDB','ITCHIO'].includes(ref.provider)).map(ref => [ref.key,ref]))
    if (!claims.size) return
    await GameSourceClaim.bulkWrite([...claims.values()].map(({key,provider,domain,externalId}) => ({updateOne:{
        filter:{owner,trackingId,key}, update:{$setOnInsert:{provider,domain,externalId}}, upsert:true,
    }})),{session})
}

// Return URLs are personal data on the same list membership as progress.
async function rememberGameLinks(context,row,trackingId) {
    if (!row.returnLinks?.length) return
    const id=row.media.externalRefs[0].externalId
    const result=await Item.updateOne({_id:trackingId,user:context.owner,mediaType:'GAME'},
        {$addToSet:{['companion.gameLinks.'+id]:{$each:row.returnLinks}}},{session:context.session})
    if (!result.matchedCount) throw missing()
}

async function importCanonicalGames(owner, key, {rows,existing}, device) {
    if (existing !== 'skip' && rows.some(row => row.privatePage || row.completeGamePage || row.addF95Source)) invalid('installed game import mode')
    if (!device && rows.some(row=>row.returnLinks)) throw browserDenied()
    const authorize = rows.some(row=>row.completeGamePage || row.addF95Source) ?
        InstalledPages.authorize(owner,device) : rows.some(row=>row.returnLinks) ? session=>fenceReadingDevice(owner,device,session) : undefined
    const previews = await Receipt.exists({owner,key}) ? new Map() : await gameDiscovery(rows)
    const inventory=rows.some(row=>row.returnLinks) ?
        await require('./desktopInventory').read(owner,device.sessionVersion) : null
    return mutate(owner,key,{rows,existing},'saved-work-game-import',async (context,tracking) => {
        const {session} = context
        const results = []
        const seen = new Set()
        for (const [index,row] of rows.entries()) {
            const previous = row.trackingId && await tracking.get(row.trackingId)
            if (row.trackingId && (!previous || previous.sequence !== row.baseRevision)) throw conflict(row.trackingId)
            const decision = !row.canonicalPage && await enrollmentIdentity(context,row,previews,previous,existing==='skip' ? tracking : null)
            if (row.canonicalPage || decision.reconcile) {
                const chosen = decision.reconcile ?? {row,previous}
                const reconciled = await InstalledPages.reconcile(context,chosen.row,chosen.previous,tracking,
                    {gameIntakeKey,selected,editTracking,redirectCollections,verifiedIntake:chosen.intake})
                await rememberGameLinks(context,row,reconciled.trackingId)
                await saveGameSourceClaims(owner,reconciled.trackingId,row.media.externalRefs,session)
                const item = await Item.findOne({_id:reconciled.trackingId,user:owner}).select(selected).session(session).lean()
                const binding = await saveTrackingBinding(context,item,reconciled.entity)
                results.push({revision:binding.trackingRevision,row:index,state:'saved',
                    outcome:{state:'linked',resolution:'identified',
                        reconciledFrom:{mediaId:chosen.previous.value.media.id,trackingId:chosen.row.trackingId},
                        saved:{...binding,historyCompleteness:'not-supplied'}},
                    acceptedEventKeys:[],skippedEventKeys:[]})
                continue
            }
            const media = await Catalog.serialize(decision.entity,session)
            const attach = row.privatePage && row.trackingId
            if (attach) {
                const before = previous.value.media
                const [ref] = row.media.externalRefs
                if (before.kind !== 'GAME' || before.workState !== 'details-under-review' ||
                    (!before.provisional || previous.value.visibility !== 'private') ||
                    before.id === media.id || decision.resolution !== 'identified' ||
                    !await Source.exists({entityId:media.id,source:ref.provider,externalId:ref.externalId,
                        lastSuccessAt:{$ne:null},'metadata.title':{$type:'string',$ne:''}}).session(session)) {
                    throw new ApiError(409,'identity_review_required','Check the F95 or VNDB match before linking this game.')
                }
                const move = {$set:{mergedInto:media.id},$inc:{identityRevision:1}}
                const source = {_id:before.id,kind:'GAME',mergedInto:null,workState:'details-under-review',identityRevision:before.revision}
                // Only the separate, explicit legacy private-to-public promotion
                // can target another work. Public enrichment never redirects.
                const moved = await Entity.updateOne({...source,provisionalOwner:owner,localKey:installedKey},move,{session})
                if (!moved.matchedCount) throw conflict(row.trackingId)
                decision.placeholderId = before.id
            }
            if (seen.has(media.id)) throw new ApiError(409,'duplicate_row','The game appears twice in this batch.',{row:index})
            seen.add(media.id)
            if (!media.provisional) await Catalog.fenceSharedWork(media.id,session)
            const matches = await tracking.byMedia(media.id,decision.placeholderId)
            const [current] = matches
            if (matches.length > 1 || row.trackingId && row.trackingId !== String(current?.resourceId)) {
                throw new ApiError(409,'personal_reconciliation_required','Select the current owner tracking entry.',{row:index})
            }
            // Only an explicit legacy private-to-public promotion can change
            // the media ID here. Duplicates have a separate review transaction.
            if (current && !attach && current.value.media.id !== media.id) {
                throw new ApiError(409,'identity_review_required','Review the enrolled game on its original page.',{row:index})
            }
            const skip = Boolean(current && existing === 'skip' && row.baseRevision === 0)
            let trackingId
            if (decision.recovery) {
                // Only the public provider set changed. Leave the list item,
                // including explicit status, progress and rating, untouched.
                trackingId = decision.recovery.trackingId
            } else if (skip) {
                trackingId = String(current.resourceId)
            } else {
                const entry = current ? row : {...row,patch:{visibility:media.provisional?'private':'public',...row.patch}}
                if (!current && row.returnLinks && entry.patch.status==='planning') {
                    const local=inventory.records.find(r=>r.externalId===row.media.externalRefs[0].externalId)
                    // An installation alone says nothing about play. Existing
                    // status choices were handled above and always win.
                    if (local?.played && !local.ambiguous) {
                        entry.patch.status=local.playedStatus??'playing'
                        if (local.playedVersion) entry.patch.lastPlayedVersion={value:local.playedVersion}
                    }
                }
                trackingId = (await editTracking(context,entry,current,media,{publicTracking:!media.provisional,
                    refreshIdentity:decision.refreshIdentity,gameIntake:decision.gameIntake})).id
            }
            await rememberGameLinks(context,row,trackingId)
            if (!skip) await saveGameHistory(owner,trackingId,row.history,session)
            if (!decision.recovery) await saveGameSourceClaims(owner,trackingId,row.media.externalRefs,session)
            const item = await Item.findOne({_id:trackingId,user:owner}).select(selected).session(session).lean()
            const binding = await saveTrackingBinding(context,item,decision.entity)
            if (decision.recovery) decision.recovery.trackingRevision = binding.trackingRevision
            const events = row.history.map(event => event.eventKey)
            const outcome = {state:decision.resolution === 'identified' ? 'linked' : 'tentative',
                resolution:decision.resolution,...(decision.reason && {reason:decision.reason}),
                ...(decision.retryAt && {retryAt:decision.retryAt}),
                ...(decision.candidateCount && {candidateCount:decision.candidateCount,choices:[],choicesComplete:false}),
                saved:{...binding,historyCompleteness:events.length ? skip ? 'partial' : 'complete' : 'not-supplied'}}
            results.push({revision:binding.trackingRevision,row:index,state:skip ? 'skipped' : 'saved',outcome,
                acceptedEventKeys:skip ? [] : events, skippedEventKeys:skip ? events : []})
        }
        return results
    },authorize,results => results.map(({revision,...result}) => result))
}

async function readGameHistory(owner, trackingId, after) {
    if (!await Item.exists({_id:trackingId,user:owner,mediaType:'GAME'})) throw missing()
    const results = await GameHistory.find({owner,trackingId,...(after && {_id:{$gt:after}})})
        .sort('_id').limit(51).select('event').lean()
    const page = results.slice(0,50)
    return {trackingId,events:page.map(row => row.event),...(results.length > 50 && {next:String(page.at(-1)._id)})}
}

async function readGameSourceClaims(owner, trackingId, after) {
    const item = await Item.findOne({_id:trackingId,user:owner,mediaType:'GAME'})
        .select('catalogEntityId +mediaIdentityId').lean()
    if (!item) throw missing()
    const work = await Catalog.byId(owner,item.catalogEntityId ?? item.mediaIdentityId,null)
    if (!work) throw missing()
    // A link-only source or private import is still a claim. Catalog membership
    // alone cannot independently confirm provider identity.
    const conflicting = item.catalogEntityId && item.mediaIdentityId &&
        String(item.catalogEntityId) !== String(item.mediaIdentityId)
    const confirmed = work.provisionalOwner || conflicting ? [] : await Source.aggregate([
        {$match:{entityId:work._id,source:{$in:['F95','VNDB']}}},
        {$project:{source:1,externalId:1,verified:gameEvidenceProjection().title}},
        {$match:{verified:true}},
    ])
    const verified = new Set(confirmed.map(({source,externalId}) =>
        canonicalEntityRef({provider:source,domain:'GAME',externalId}).key))
    const rows = await GameSourceClaim.find({owner,trackingId,...(after && {_id:{$gt:after}})})
        .sort('_id').limit(51).select('key provider domain externalId').lean()
    const page = rows.slice(0,50)
    return {trackingId, claims:page.map(({key,provider,domain,externalId}) =>
        ({provider,domain,externalId,verification:verified.has(key) ? 'verified' : 'unverified'})),
    ...(rows.length > 50 && {next:String(page.at(-1)._id)})}
}

async function changeResource(owner, role, key, operation) {
    return mutate(owner, key, operation, 'mutation', async (context, tracking) => {
        if (operation.type === 'identity') {
            const media = await Catalog.saveIdentity(owner, role, operation.media, operation.baseRevision, context.session)
            return [{type: 'identity', id: String(media._id), revision: media.identityRevision}]
        }
        if (operation.type === 'collection') return [await editCollection(context, operation)]
        const current = await tracking.get(operation.id)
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
    const matches = tracking instanceof Map ? [...tracking.values()].filter(entry => entry.value.media.id === media.id) :
        await tracking.byMedia(media.id)
    const duplicates = matches.filter(entry => String(entry.resourceId) !== operation.id)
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

async function runReadingCapture(owner, device, apply, revised) {
    return runSavedReading(owner, apply, revised, session => fenceReadingDevice(owner, device, session))
}

async function runSavedReading(owner, apply, revised, verify) {
    return transaction(owner, async context => {
        await verify(context.session)
        // Resolve legacy list entries before searching for collisions. In an upgraded
        // library the only relevant personal rows are the source's existing tracking
        // and every entry for the resolved destination, under the same account fence.
        if (!revised || await Item.exists({user:owner,mediaIdentityId:null}).session(context.session)) {
            return apply({context,tracking:await reconcile(context),editTracking,linkTracking})
        }
        const tracking = new Map()
        const loadTracking = async (selection, targetId) => {
            // A redirect may still have an old list pointer, including a longer
            // chain. Fall back to the normal resolver rather than miss a collision.
            const merged = targetId && await Entity.exists({mergedInto:targetId}).session(context.session)
            const scope = targetId && tracking.size ? {...selection,_id:{$nin:[...tracking.keys()]}} : selection
            const rows = await reconcile(context,merged ? undefined : scope)
            for (const [id,row] of rows) if (!tracking.has(id)) tracking.set(id,row)
        }
        return apply({context, tracking, loadTracking, editTracking, linkTracking})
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
    const item=await Item.findOne({_id:id,user:owner,mediaType:{$in:readingKinds}}).select('catalogEntityId +mediaIdentityId').lean()
    if (!item) throw missing()
    const rows = await ReadingRecovery.find({owner,trackingId:id}).sort('sourceKey').lean()
    if (!rows.length) throw missing()
    return inventoryRows(rows.filter(row=>sourceForWork(row,item.catalogEntityId??item.mediaIdentityId)))
}

const inventoryRows = (rows, revised = false, selectedSource) => rows.filter(readerSource).map(row => ({sourceKey:row.sourceKey,...row.capture,
    ...(row.capture.observations && {observations:row.capture.observations.filter(event=>!catalogUrl(event.url) && !catalogUrl(event.alternateUrl))}),
    ...(row.retained && {retained:row.retained}), ...(revised && {sourceRevision:row.sourceRevision ?? 0,
        resolution:row.resolution ?? null,...(selectedSource === row.sourceKey && {selected:true})})}))

function observationPage(trackingId, sourceKey, rows) {
    const page = rows.slice(0,50)
    return {sourceKey, trackingId, observations:page.filter(event=>!catalogUrl(event.resumeUrl)).map(({eventKey,resumeUrl,resumeChapter,observedAt}) =>
        ({eventKey, resumeUrl, resumeChapter:resumeChapter ?? null, observedAt})),
        ...(rows.length > 50 && {next:String(page.at(-1)._id)})}
}

async function readInventoryObservations(owner, trackingId, device, sourceKey, after) {
    if (!await Device.exists(browserFilter(owner,device))) throw browserDenied()
    const [source,item]=await Promise.all([
        ReadingRecovery.findOne({owner,trackingId,sourceKey}).select('mediaId capture.origin capture.resumeUrl').lean(),
        Item.findOne({_id:trackingId,user:owner,mediaType:{$in:readingKinds}}).select('catalogEntityId +mediaIdentityId').lean(),
    ])
    if (!source || !item || !sourceForWork(source,item.catalogEntityId??item.mediaIdentityId)) throw missing()
    const rows = await ReadingObservation.find({owner, sourceKey, ...(after && {_id:{$gt:after}})})
        .sort('_id').limit(51).select('eventKey resumeUrl resumeChapter observedAt').lean()
    return observationPage(trackingId,sourceKey,rows)
}

// Verify the current owner rows together. Never treat a batch receipt as inventory,
// or an observation for a different binding as proof of this source.
async function readReadingPage(owner, requested, device) {
    return transaction(owner, async context => {
        const {session} = context
        await fenceReadingDevice(owner,device,session)
        const ids = [...new Set(requested.map(row => row.trackingId))]
        const items = await Item.find({user:owner,_id:{$in:ids},mediaType:{$in:readingKinds}})
            .select(selected).session(session).lean()
        const workId = item => item.catalogEntityId ?? item.mediaIdentityId
        const entities = await Entity.find({_id:{$in:items.map(workId).filter(Boolean)},
            provisionalOwner:{$in:[owner,null]},mergedInto:null}).session(session).lean()
        const catalog = await Catalog.describeAll(entities,session)
        const changes = await Change.find({owner,type:'tracking',resourceId:{$in:ids}}).session(session).lean()
        const previous = new Map(changes.map(change => [String(change.resourceId),change]))
        const bindings = new Map()
        const chosen = new Map()
        for (const item of items) {
            const identity = catalog.get(String(workId(item)))
            if (!identity) continue // A redirect needs the individual recovery path.
            const id = String(item._id)
            const value = trackingValue(item,identity)
            const change = await record(context,'tracking',item._id,value,previous.get(id))
            bindings.set(id,savedBinding(value,id,change.sequence))
            chosen.set(id,item.companion?.resumeSourceKey)
        }
        // The owner/source/_id index bounds each lookup even after years of reading.
        const account = new mongoose.Types.ObjectId(String(owner))
        const sources = await ReadingRecovery.aggregate([
            {$match:{owner:account, sourceKey:{$in:requested.map(row => row.sourceKey)},
                trackingId:{$in:ids.map(id => new mongoose.Types.ObjectId(id))}}},
            {$lookup:{from:ReadingObservation.collection.name,let:{source:'$sourceKey'},pipeline:[
                {$match:{owner:account,$expr:{$eq:['$sourceKey','$$source']}}},
                {$sort:{_id:1}},{$limit:51},{$project:{eventKey:1,resumeUrl:1,resumeChapter:1,observedAt:1}},
            ],as:'events'}},
        ]).session(session)
        const byKey = new Map(sources.map(row => [row.sourceKey,row]))
        return {ownerId:String(owner),items:requested.map(({trackingId,sourceKey}) => {
            const binding = bindings.get(trackingId)
            const row = byKey.get(sourceKey)
            if (!binding || !row || !sourceForWork(row,binding.mediaId) || String(row.trackingId) !== trackingId) return {trackingId,sourceKey,missing:true}
            return {binding,rows:inventoryRows([row],true,chosen.get(trackingId)),...observationPage(trackingId,sourceKey,row.events)}
        })}
    })
}

async function readReadingBinding(owner, trackingId, device) {
    return transaction(owner, async context => {
        const {session} = context
        await fenceReadingDevice(owner,device,session)
        const item = await Item.findOne({_id:trackingId,user:owner,mediaType:{$in:readingKinds}}).select(selected).session(session).lean()
        const workId = item?.catalogEntityId ?? item?.mediaIdentityId
        const entity = workId && await Catalog.byId(owner,workId,session)
        if (!entity) throw missing()
        const rows = await ReadingRecovery.find({owner,trackingId}).sort('sourceKey').session(session).lean()
        if (!rows.length) throw missing()
        return {rows:inventoryRows(rows.filter(row=>sourceForWork(row,entity._id)),true,item.companion?.resumeSourceKey),
            binding:await saveTrackingBinding(context,item,entity)}
    })
}

async function writeReadingProgress(owner, key, input, device) {
    const {trackingId, sourceKey, baseTrackingRevision, baseSourceRevision} = input
    const choosing = !device && Boolean(input.eventKey && input.mediaId)
    if (!device && !choosing) throw browserDenied()
    const response = await mutate(owner,key,input,choosing ? 'reading-resume-choice' : 'reading-source-progress',async (context,tracking) => {
        const {session} = context
        const current = await tracking.get(trackingId)
        const filter = {owner,trackingId,sourceKey}
        const row = await ReadingRecovery.findOne(filter).session(session).lean()
        if (!row || !current || !sourceForWork(row,current.value.media.id) || !readingKinds.includes(current.value.media.kind)) throw missing()
        if (choosing && current.value.media.id !== input.mediaId) throw missing()
        if (current.sequence !== baseTrackingRevision) throw conflict(trackingId)
        const currentSourceRevision = row.sourceRevision ?? 0
        if (currentSourceRevision !== baseSourceRevision) {
            throw new ApiError(409,'source_revision_conflict','The reader source changed. Read the current inventory before retrying.')
        }
        let observation = input.observation
        if (choosing) {
            // A Website choice references an existing, owner-scoped observation.
            // It cannot introduce a URL or manufacture a new reading event.
            const event = await ReadingObservation.findOne({owner,sourceKey,eventKey:input.eventKey}).session(session).lean()
            if (!event) throw missing()
            observation = {resumeUrl:event.resumeUrl,resumeChapter:event.resumeChapter ?? null,observedAt:event.observedAt.toISOString()}
        }
        validateSeriesObservation({resumeUrl:row.capture.resumeUrl,
            resumeChapter:row.capture.resumeChapter ?? null},row.capture)
        validateSeriesObservation(observation,row.capture)
        const {resumeUrl, resumeChapter, observedAt} = observation
        if (row.splitSource && resumeChapter !== null && splitBoundary(current.value.media,[resumeChapter])) {
            throw new ApiError(409,'reading_scope_conflict','Check which work this chapter belongs to before advancing the combined source.')
        }
        const eventKey = choosing ? input.eventKey : (await saveObservations(owner,sourceKey,[observation],session))[0]
        // A queued event from a different reader can arrive after a deliberate
        // choice on this work, even with freshly reconciled base revisions.
        // It belongs in history but cannot move the cross-device pointer back.
        const newerThan = capture => observedAt > (capture.progress?.observedAt ?? '') &&
            observedAt > (capture.chosenAt ?? '')
        let projected = choosing || newerThan(row.capture)
        if (projected && !choosing) {
            const active = await Item.findOne({_id:trackingId,user:owner}).select('_id +companion').session(session).lean()
            const selectedKey = active?.companion?.resumeSourceKey
            if (selectedKey && selectedKey !== sourceKey) {
                const selected = await ReadingRecovery.findOne({owner,trackingId,sourceKey:selectedKey})
                    .select('capture.progress.observedAt capture.chosenAt').session(session).lean()
                projected = Boolean(selected?.capture && newerThan(selected.capture))
            }
        }
        let sourceRevision = currentSourceRevision
        if (projected) {
            const latest = {url:resumeUrl, chapter:resumeChapter, episodeId:null,
                displayChapter:resumeChapter, availability:'unchecked'}
            const previous = (row.capture.observations ?? []).filter(item => item.url !== resumeUrl ||
                (item.displayChapter ?? item.chapter) !== resumeChapter)
            const capture = {...row.capture, resumeUrl, resumeChapter,
                ...(choosing && {chosenAt:new Date().toISOString()}),
                progress:{...row.capture.progress,resumeChapter,observedAt}, observations:[latest,...previous].slice(0,40)}
            await ReadingRecovery.updateOne(filter,{$set:{capture},$inc:{sourceRevision:1}},{session})
            sourceRevision++
            if (current.value.resumeChapter !== resumeChapter) {
                await editTracking(context,{baseRevision:baseTrackingRevision,patch:{resumeChapter}},current)
            }
            await Item.updateOne({_id:trackingId,user:owner},{$set:{'companion.resumeSourceKey':sourceKey}},{session})
        }
        const entity = await Catalog.byId(owner,current.value.media.id,session)
        const item = await Item.findOne({_id:trackingId,user:owner}).select(selected).session(session).lean()
        if (!entity || !item) throw missing()
        // Moving to another URL at the same chapter must still fence older edits.
        const binding = await saveTrackingBinding(context,item,entity,projected)
        return [{revision:binding.trackingRevision,sourceKey,sourceRevision,eventKey,projected,binding}]
    },choosing ? undefined : session => fenceReadingDevice(owner,device,session),results => results.map(({revision,...result}) => result))
    return response.results[0]
}

function inventoryProgress(capture) {
    return {status:'planning',...(capture.resumeChapter && {resumeChapter:capture.resumeChapter})}
}

async function saveInventory(owner,key,rows,device) {
    return mutate(owner,key,rows,'reading-inventory',async (context,tracking) => {
        const {session} = context
        const byMedia = new Map()
        const results = []
        for (const {sourceKey,mediaId,resolution,capture,personal} of rows) {
            const stored = await ReadingRecovery.findOne({owner,sourceKey}).session(session).lean()
            if (stored) {
                const current = await tracking.get(String(stored.trackingId))
                if (!current || !sourceForWork(stored,current.value.media.id) ||
                    mediaId && current.value.media.id !== mediaId || !isDeepStrictEqual(stored.capture,capture)) {
                    throw new ApiError(409,'reading_inventory_changed','Review the existing recovery record before changing it')
                }
                results.push({type:'tracking',id:String(stored.trackingId),sourceKey,skipped:true})
                continue
            }
            const entity = resolution ? await ReadingResolution.resolveForSave(owner,device,sourceKey,resolution,session) :
                mediaId ? await Catalog.byId(null,mediaId,session) : await Catalog.importIdentity(owner,{kind:'MANGA',title:capture.title,localKey:'browser-inventory:'+sourceKey},session)
            if (!entity || !readingKinds.includes(entity.kind)) throw missing()
            const media = await Catalog.serialize(entity,session)
            const matches = byMedia.get(media.id) ?? (await tracking.byMedia(media.id))
                .map(row=>({type:'tracking',id:String(row.resourceId),revision:row.sequence}))
            if (matches.length > 1) throw new ApiError(409,'duplicate_tracking','Review duplicate Website entries before importing reading recovery')
            let result = matches[0]
            if (!result) {
                result = await editTracking(context,{baseRevision:0,patch:{...inventoryProgress(capture),...personal}},null,media)
                byMedia.set(media.id,[result])
            }
            await ReadingRecovery.create([{owner,sourceKey,trackingId:result.id,mediaId:media.id,capture}],{session})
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
        const current = await tracking.get(input.id)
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
                        const values = {mediaId:media.id,enrichment:{state:'accepted',rejected,target:media.id}}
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
        const matches = await tracking.byMedia(edition.id)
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
    return exactResume(item)
}

async function saveExactResume(owner, key, operation, device) {
    const {id, baseRevision, sourceRevision, resume} = operation
    const response = await mutate(owner,key,operation,'exact-reading-resume',async (context, tracking) => {
        const {session} = context
        const current = await tracking.get(id)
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

// Provider metadata can be verified or removed without an edit to the
// user's tracking record. Refresh the coverage even on an empty last page.
async function gameLinkCoverage({owner,session}) {
    const chosenPlans = await Item.distinct('_id',{user:owner,mediaType:{$in:gameKinds},
        status:'planning','companion.statusChosen':true}).session(session)
    const ids = await Item.distinct('catalogEntityId',{user:owner,mediaType:{$in:gameKinds},
        catalogEntityId:{$ne:null}}).session(session)
    const rows = ids.length ? await Source.aggregate([
        {$match:{entityId:{$in:ids},source:{$in:['F95','VNDB']}}},
        {$project:{entityId:1,source:1,verified:gameEvidenceProjection().title,
            externalId:1,historical:'$metadata.historical',errorCode:'$error.code'}},
    ]).session(session) : []
    const lookups = ids.length ? await Entity.find({_id:{$in:ids},provisionalOwner:null,mergedInto:null,
        workState:'details-under-review','vndbLookup.state':{$exists:true}})
        .select('_id vndbLookup.state').session(session).lean() : []
    const providers = new Map()
    const f95Issues = {}
    for (const row of rows) {
        const id = String(row.entityId)
        // A failed refresh can coexist with a valid archival snapshot.
        // This diagnostic never grants a verified identity or a cleanup permission.
        if (row.source==='F95' && /^[1-9]\d{0,14}$/.test(row.externalId)) {
            const issue = row.historical===true ? 'historical' : row.errorCode==='not_found' ? 'not-found' :
                row.errorCode ? 'failed' : !row.verified ? 'unverified' : null
            if (issue) (f95Issues[id] ??= []).push({thread:row.externalId,issue})
        }
        if (!row.verified) continue
        if (!providers.has(id)) providers.set(id,new Set())
        providers.get(id).add(row.source)
    }
    return {revision:1,ownerId:String(owner),...(chosenPlans.length && {chosenPlans:chosenPlans.map(String)}),
        f95Issues,
        ...(lookups.length && {vndbLookups:Object.fromEntries(lookups.map(game=>[String(game._id),game.vndbLookup.state]))}),
        byMedia:Object.fromEntries(
        [...providers].map(([id,links])=>[id,[...links].sort()]))}
}

async function sync(owner, after, limit, savedWorkRevision, gameLinks) {
    return transaction(owner, async context => {
        await refreshChanges(context)
        if (after > context.sequence) throw new ApiError(409, 'cursor_reset', 'Cursor is ahead of this account. Start a fresh sync.')
        const rows = await Change.find({owner, sequence: {$gt: after}}).sort('sequence').limit(limit + 1).session(context.session).lean()
        const hasMore = rows.length > limit
        const changes = rows.slice(0, limit).map(serialize).map(change => {
            if (change.type !== 'tracking' || change.deleted) return change
            if (savedWorkRevision) return {...change,value:savedBinding(change.value, change.id, change.revision)}
            if (change.value.status === 'caught-up') return {...change,value:{...change.value,status:'playing'}}
            return change
        })
        return {changes, cursor: hasMore ? changes.at(-1).revision : context.sequence, hasMore,
            ...(gameLinks && !hasMore && {gameLinks:await gameLinkCoverage(context)})}
    })
}

async function exportAccount(owner) {
    return transaction(owner,accountSnapshot)
}

async function accountSnapshot(context) {
    const {owner,session} = context
    await reconcile(context)
    const live = await Change.find({owner, deleted: false}).sort('sequence').session(session).lean()
    const tracking = live.filter(entry => entry.type === 'tracking').map(serialize)
    const collections = live.filter(entry => entry.type === 'collection').map(serialize)
    const privateIds = await Entity.find({provisionalOwner: owner, mergedInto: null}).select('_id').session(session).lean()
    const ids = new Set([...privateIds.map(row => String(row._id)), ...tracking.map(entry => entry.value.media.id),
        ...collections.flatMap(entry => entry.value.mediaIds)])
    const media = await Entity.find({_id: {$in: [...ids]}, provisionalOwner: {$in: [owner, null]}, mergedInto: null})
        .select('+workIntakeKey').sort('_id').session(session).lean()
    const identities = [...(await Catalog.describeAll(media, session)).values()]
    return {format: 'omnilist-companion', version: 1, exportedAt: new Date().toISOString(),
        cursor: context.sequence, tracking, collections, identities}
}

function undoInstalledPage(owner,device,key,body) {
    return InstalledPages.undo(owner,device,key,body,{mutate,saveTrackingBinding,selected})
}

module.exports = {undoInstalledPage,recentInstalledPages:InstalledPages.recent,combineInstalledGames,readInventory,readInventoryObservations,readReadingBinding,readReadingPage,writeReadingProgress,saveInventory,readInventoryEnrichment,changeInventoryEnrichment,listInventoryEnrichment,readExactResume,saveExactResume,saveReviewedReading,importRows,importCanonicalGames,readGameHistory,readGameSourceClaims,changeResource,sync,exportAccount,runReadingCapture,runMaintainerReadingReview,saveWebsiteTracking,saveTrackingBinding,workTracking,redirectCollections,
    transaction,fenceReadingDevice,accountSnapshot,listShape,editCollection,trackingValue,selected,runSavedReading}
