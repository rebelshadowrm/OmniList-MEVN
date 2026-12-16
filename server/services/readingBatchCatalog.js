const {createHash, randomUUID} = require('node:crypto')
const {isDeepStrictEqual} = require('node:util')
const Catalog = require('./companionCatalog')
const Companion = require('./companion')
const Resolution = require('./readingResolution')
const Providers = require('./readingBatchProviders')
const Item = require('../models/mediaListItem')
const MaintainerReview = require('../models/readingMaintainerReview')
const {ReadingRecovery} = require('../models/companion')
const {saveObservations} = require('./readingObservations')
const {ApiError} = require('../utils/companionInput')
const {publicText, serialComic} = require('../utils/readingTitle')
const {validateSeriesObservation} = require('../utils/readingBatchInput')

function multiplePublisherScopes(synopsis) {
    const section = /\*\*original (?:webtoon|comic|manga):\*\*\s*([^]*?)(?:\*\*|$)/iu.exec(synopsis ?? '')?.[1]
    const scopes = section?.match(/\b(?:s|season\s*)\d+(?:[-–]\d+)?\s*:/giu)
    return new Set(scopes?.map(scope => scope.match(/\d+(?:[-–]\d+)?/u)[0])).size > 1
}

const termsFor = (capture, allowProviders) => ({
    title:capture.title, aliases:capture.aliases, creators:capture.creators,
    synopsis:capture.synopsis, kind:capture.medium, allowProviders, rankMetadata:true, includeAllChoices:true,
    mixedScope:multiplePublisherScopes(capture.synopsis),
})
const changed = () => new ApiError(409, 'reading_resolution_changed', 'Read the current catalog choices before linking this source.')

async function decide(owner, capture, allowProviders, {localOnly = false, lookup, checkpoint} = {}) {
    const existing = await ReadingRecovery.findOne({owner, sourceKey:capture.sourceKey}).select('trackingId resolution').lean()
    if (existing && (!existing.resolution || existing.resolution === 'identified')) {
        const item = await boundMedia(owner, existing.trackingId)
        if (item) return {state:'bound'}
    }
    const terms = termsFor(capture, allowProviders)
    const local = await Resolution.shared(owner, terms)
    if (local.state !== 'miss') return local
    if (!allowProviders) return {...local, reason:'providers-not-requested'}
    if (localOnly && Providers.configuredProviders().length) return {state:'needs-provider'}
    return Providers.fallback(terms, Resolution.termsFor(terms), {
        compare:Resolution.compareCatalog, connectorIdentity:Resolution.connectorIdentity,
        findExisting:identity => Catalog.exact(null, {externalRefs:identity.externalRefs}, null, true),
    }, {lookup, checkpoint})
}

async function boundMedia(owner, trackingId) {
    const item = await Item.findOne({_id:trackingId, user:owner}).select('catalogEntityId +mediaIdentityId').lean()
    const id = item?.catalogEntityId ?? item?.mediaIdentityId
    return id && Catalog.byId(null, id, null)
}

function captureSource(capture) {
    const {source, progress = {}} = capture
    return {title:capture.title, origin:source.origin, resumeUrl:source.resumeUrl,
        ...(source.series && {series:source.series, pattern:source.chapterPattern}),
        ...(progress.resumeChapter && {resumeChapter:progress.resumeChapter}),
        progress, observations:[{url:source.resumeUrl, chapter:progress.resumeChapter ?? null, episodeId:null,
            displayChapter:progress.resumeChapter ?? null, availability:'unchecked'}]}
}

function mergeCapture(previous, capture) {
    if (!previous) return capture
    const date = previous.progress?.observedAt
    const [observation] = capture.observations
    const history = previous.observations ?? []
    const repeat = history.some(item => item.url === observation.url &&
        (item.displayChapter ?? item.chapter) === observation.chapter)
    if ((date && date >= (capture.progress.observedAt ?? '')) || (previous.resumeUrl && !capture.progress.observedAt)) {
        return repeat ? previous : {...previous, observations:[...history, observation].slice(0, 40)}
    }
    const observed = [observation, ...history.filter(item => item.url !== observation.url ||
        (item.displayChapter ?? item.chapter) !== observation.chapter)].slice(0, 40)
    const progress = {...previous.progress, ...capture.progress}
    // A new URL can carry an unknown resume chapter. Its predecessor still
    // retains the old chapter in its original observation.
    if (capture.resumeUrl !== previous.resumeUrl && !capture.progress.resumeChapter) delete progress.resumeChapter
    return {...capture, progress, observations:observed}
}

function reviewChoices(decision) {
    return (decision.items ?? []).map(item => {
        const choiceId = randomUUID()
        const source = decision.source
        const view = publicChoice({choiceId, item, source})
        if (source === 'omnilist') return {view, selection:{choiceId, source, item:{id:item.id, revision:item.revision}}}

        const {identity, existing} = item
        return {view, selection:{choiceId, source, item:{identity, existing}}}
    })
}

function excerpt(value, bytes) {
    if (typeof value !== 'string') return ''
    let remaining = bytes
    let text = ''
    for (const character of value) {
        remaining -= Buffer.byteLength(character)
        if (remaining < 0) break
        text += character
    }
    return text
}

function publicChoice({choiceId, item, source}) {
    const details = item.publication?.editionDetails
    const creators = item.creators?.length ? item.creators : details?.creatorCredits?.length
        ? details.creatorCredits : (details?.creators ?? []).map(name => ({name}))
    const aliases = (item.aliases ?? []).slice(0, 2).map(alias => excerpt(alias?.title ?? alias, 100)).filter(Boolean)
    return {choiceId, title:excerpt(item.title, 240), medium:item.kind, ...(source === 'omnilist' && {mediaId:item.id}),
        ...(item.provider && {provider:item.provider}), ...(item.format && {format:item.format}),
        ...(aliases.length && {aliases}),
        ...(creators.length && {creators:creators.slice(0, 2).map(({name, role}) => ({
            name:excerpt(name, 100), ...(role && {role:excerpt(role, 48)}),
        }))}), ...(details?.description && {synopsis:excerpt(details.description, 240)}),
        ...(item.attribution?.url && {reference:item.attribution.url})}
}

async function selectedEntity(owner, capture, selection, session) {
    const {item, source} = selection
    if (source === 'omnilist') {
        const media = await Catalog.byId(null, item.id, session)
        if (!media || String(media._id) !== item.id || (media.identityRevision ?? 0) !== item.revision ||
            !serialComic(media)) throw changed()
        return media
    }
    return Resolution.resolveDecision(owner, termsFor(capture, true), {state:'single', source, item}, session)
}

function placeholderInput(capture) {
    let description
    try { description = publicText(capture.synopsis, 4000) } catch { /* Optional public description. */ }
    const credits = capture.creators ?? []
    return {kind:capture.medium ?? 'MANGA', title:capture.title,
        aliases:capture.aliases.map(title => ({title, language:'und'})),
        publication:{editionDetails:{...(description && {description}),
            ...(credits.length && {creatorCredits:credits, creators:[...new Set(credits.map(credit => credit.name))]})}}}
}

function resolutionFor(decision, pending, review) {
    if (!pending) return 'identified'
    if (review) return 'ambiguous'
    if (decision.state === 'deferred') {
        return decision.reason === 'authentication_required' ? 'authentication-required' :
            ['incomplete','partial','provider-title-length','fixture_missing','fixture_incomplete'].includes(decision.reason) ? 'incomplete' : 'retryable'
    }
    return decision.confirmedEmptyProviders?.length || decision.reason === 'no-compatible-edition' ? 'no-match' :
        decision.reason === 'providers-not-requested' ? 'not-searched' : 'incomplete'
}

async function persist({owner, device, capture, decision, previous, save, savedWorkRevision, retryAt, evidenceRevision}) {
    return Companion.runReadingCapture(owner, device, async ({context, tracking, editTracking, linkTracking}) => {
        const {session} = context
        const filter = {owner, sourceKey:capture.sourceKey}
        const stored = await ReadingRecovery.findOne(filter).session(session).lean()
        const current = stored && tracking.get(String(stored.trackingId))
        if (stored && !current) throw changed()
        if (previous && (!current || String(current.resourceId) !== previous.trackingId ||
            current.value.media.id !== previous.mediaId || !(current.value.media.provisional ||
                savedWorkRevision && stored.resolution === 'ambiguous'))) throw changed()
        if (previous?.saved && savedWorkRevision && (current.sequence !== previous.saved.trackingRevision ||
            current.value.media.revision !== previous.saved.mediaRevision)) throw changed()

        const privateCapture = savedWorkRevision && stored ? stored.capture : mergeCapture(stored?.capture, captureSource(capture))
        if (savedWorkRevision && stored) {
            for (const event of capture.source.observations ?? []) validateSeriesObservation(event, stored.capture)
        }
        if (decision.state === 'keep') {
            if (savedWorkRevision) throw changed()
            const outcome = {state:'tentative', reason:'kept-private', mediaId:previous.mediaId, trackingId:previous.trackingId}
            await save({outcome}, session)
            return outcome
        }

        let entity
        const alreadyLinked = current && !current.value.media.provisional &&
            (!stored.resolution || stored.resolution === 'identified')
        if (alreadyLinked) entity = await Catalog.byId(null, current.value.media.id, session)
        else if (decision.state === 'bound') throw changed()
        else if (decision.state === 'select') entity = await selectedEntity(owner, capture, decision.selection, session)
        else if (decision.state === 'single') entity = await Resolution.resolveDecision(owner, termsFor(capture, true), decision, session)
        else if (current && (!savedWorkRevision || !current.value.media.provisional)) {
            entity = await Catalog.byId(owner, current.value.media.id, session)
        } else if (savedWorkRevision) {
            const intakeKey = createHash('sha256').update(owner + ':' + capture.sourceKey).digest('hex')
            entity = await Catalog.ensureSharedPlaceholder(placeholderInput(capture), intakeKey, session)
        }
        else entity = await Catalog.importIdentity(owner, {kind:capture.medium ?? 'MANGA', title:capture.title,
            localKey:'browser-inventory:' + capture.sourceKey}, session)
        if (!entity) throw changed()
        const media = await Catalog.serialize(entity, session)
        const targets = [...tracking.values()].filter(entry => entry.value.media.id === media.id)
        const multiple = targets.length > 1
        if (multiple && decision.state === 'select') {
            throw new ApiError(409, 'duplicate_tracking', 'Review duplicate Website list entries before selecting this edition.')
        }

        let trackingId = current && String(current.resourceId)
        if (multiple && !alreadyLinked) {
            // Keep the source resumable while the owner resolves duplicate list entries.
            entity = current ? await Catalog.byId(owner, current.value.media.id, session) :
                await Catalog.importIdentity(owner, {kind:capture.medium ?? 'MANGA', title:capture.title,
                    localKey:'browser-inventory:' + capture.sourceKey}, session)
        }
        const target = String(entity._id) === media.id ? media : await Catalog.serialize(entity, session)
        if (savedWorkRevision && !target.provisional) await Catalog.fenceSharedWork(target.id, session)
        if (current && !multiple && current.value.media.id !== target.id) {
            const linked = await linkTracking(context, {id:trackingId, mediaId:target.id, baseRevision:current.sequence, patch:{}},
                current, tracking, savedWorkRevision ? undefined : async (_media, duplicate) => {
                    if (!duplicate) return
                    if (await ReadingRecovery.countDocuments({owner, trackingId}).session(session) !== 1) throw changed()
                    const {media:oldMedia, ...reading} = current.value
                    const original = await Item.findOne({_id:trackingId, user:owner}).select('+privateExactResume').session(session).lean()
                    const exactResume = original?.privateExactResume?.resume
                    const retained = {...stored.retained, ...reading, ...(exactResume && {exactResume})}
                    await ReadingRecovery.updateOne(filter, {$set:{trackingId:duplicate.resourceId, retained}}, {session})
                })
            trackingId = linked.id
        } else if (!current) {
            const existing = !multiple && targets[0]
            if (existing) trackingId = String(existing.resourceId)
            else {
                const {completedChapter, resumeChapter} = privateCapture.progress
                const item = await editTracking(context, {baseRevision:0, patch:{status:capture.status ?? 'planning', completedChapter, resumeChapter}},
                    null, target, {publicTracking:Boolean(savedWorkRevision)})
                trackingId = item.id
            }
        }
        if (!savedWorkRevision && current && (capture.status !== undefined || capture.source.observations !== undefined) && !multiple &&
            (!stored.capture.progress?.observedAt || capture.progress.observedAt > stored.capture.progress.observedAt) &&
            String(current.resourceId) === trackingId && current.value.media.id === target.id) {
            const {completedChapter, resumeChapter} = capture.progress
            await editTracking(context, {baseRevision:current.sequence, patch:{
                ...(capture.status !== undefined && {status:capture.status}), ...(completedChapter !== undefined && {completedChapter}),
                ...(resumeChapter !== undefined && {resumeChapter}),
            }}, current)
        }
        const pending = target.provisional || Boolean(savedWorkRevision && !alreadyLinked && !['single','select'].includes(decision.state))
        const review = pending && (multiple || ['review', 'private'].includes(decision.state))
        const resolution = savedWorkRevision ? resolutionFor(decision, pending, review) : undefined
        if (!stored || resolution !== stored.resolution || trackingId !== String(stored.trackingId) || !isDeepStrictEqual(stored.capture, privateCapture)) {
            const captureChanged = !stored || !isDeepStrictEqual(stored.capture, privateCapture)
            await ReadingRecovery.updateOne(filter, {$set:{trackingId, capture:privateCapture, ...(resolution && {resolution})},
                ...(captureChanged && {$inc:{sourceRevision:1}})}, {upsert:true, session})
        }
        await saveObservations(owner, capture.sourceKey, capture.source.observations, session)
        const choices = review && !multiple ? reviewChoices(decision) : []
        const reason = multiple ? 'duplicate-tracking' : decision.reason ?? (review ? 'multiple-candidates' : 'no-catalog-match')
        const state = !pending ? 'linked' : review ? 'review' : retryAt ? 'deferred' : 'tentative'
        const outcome = {state, trackingId, mediaId:target.id, ...(resolution && {resolution}),
            ...(pending && {reason}),
            ...(review && {choices:choices.map(({view}) => savedWorkRevision ? {
                choiceId:view.choiceId, ...(view.mediaId && {mediaId:view.mediaId}), evidence:{
                    kind:view.medium,title:view.title,aliases:view.aliases ?? [],creators:view.creators ?? [],
                    ...(view.format && {format:view.format}), ...(view.synopsis && {synopsis:view.synopsis}),
                },
            } : view)}),
            ...(review && (savedWorkRevision || Number.isInteger(decision.candidateCount)) && {
                ...(decision.candidateCountLowerBound ? {candidateCountLowerBound:decision.candidateCountLowerBound} :
                    {candidateCount:decision.candidateCount ?? choices.length}),
                choicesComplete:choices.length >= 2 && decision.choicesComplete !== false,
                ...(savedWorkRevision && {evidenceRevision}),
            })}
        if (review && current) {
            await MaintainerReview.updateOne({owner, trackingId, state:'pending'}, {$set:{state:'superseded'}}, {session})
        }
        if (target.provisional && outcome.state === 'tentative' && decision.confirmedEmptyProviders?.length) {
            const currentCatalog = await Resolution.shared(owner, termsFor(capture, true), session)
            if (currentCatalog.state !== 'miss') throw changed()
            const {title, aliases, medium} = capture
            await MaintainerReview.updateOne({trackingId}, {$setOnInsert:{owner, provisionalId:target.id,
                title, aliases, medium, providers:decision.confirmedEmptyProviders}}, {session, upsert:true})
        }
        const savedItem = await Item.findOne({_id:trackingId, user:owner}).select('+companion +companionPrivate +mediaIdentityId +notes +personalTags +playedVersion +installedVersion +savedVersion')
            .session(session).lean()
        if (!savedItem) throw changed()
        const binding = await Companion.saveTrackingBinding(context, savedItem, entity)
        await save({outcome:{...outcome, saved:{...binding, sourceKey:capture.sourceKey}}, retryAt,
            ...(review && {choices:choices.map(choice => choice.selection)})}, session)
        return {...outcome, saved:{...binding, sourceKey:capture.sourceKey}}
    })
}

module.exports = {decide, persist}
