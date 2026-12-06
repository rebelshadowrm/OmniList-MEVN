const {randomUUID} = require('node:crypto')
const {isDeepStrictEqual} = require('node:util')
const Catalog = require('./companionCatalog')
const Companion = require('./companion')
const Resolution = require('./readingResolution')
const Providers = require('./readingBatchProviders')
const Item = require('../models/mediaListItem')
const MaintainerReview = require('../models/readingMaintainerReview')
const {ReadingRecovery} = require('../models/companion')
const {ApiError} = require('../utils/companionInput')
const {serialComic, titleKey} = require('../utils/readingTitle')

const termsFor = (capture, allowProviders) => ({
    title:capture.title, aliases:capture.aliases, creators:capture.creators,
    synopsis:capture.synopsis, kind:capture.medium, allowProviders, rankMetadata:true,
})
const changed = () => new ApiError(409, 'reading_resolution_changed', 'Read the current catalog choices before linking this source.')

async function decide(owner, capture, allowProviders, {localOnly = false} = {}) {
    const existing = await ReadingRecovery.findOne({owner, sourceKey:capture.sourceKey}).select('trackingId').lean()
    if (existing) {
        const item = await boundMedia(owner, existing.trackingId)
        if (item) return {state:'bound'}
    }
    const terms = termsFor(capture, allowProviders)
    const local = await Resolution.shared(owner, terms)
    if (local.state !== 'miss') return local
    if (!allowProviders) return {...local, reason:'providers-not-requested'}
    if (localOnly && Providers.configuredProviders().length) return {state:'needs-provider'}
    return Providers.fallback(terms, Resolution.termsFor(terms), {
        compare:Resolution.compare, connectorIdentity:Resolution.connectorIdentity,
        findExisting:identity => Catalog.exact(null, {externalRefs:identity.externalRefs}, null, true),
    })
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

function reviewChoices(decision, capture) {
    return (decision.items ?? []).slice(0, 4).map(item => {
        const choiceId = randomUUID()
        const source = decision.source
        const view = publicChoice({choiceId, item, source})
        if (source === 'omnilist') return {view, selection:{choiceId, source, item:{id:item.id, revision:item.revision}}}

        const {identity, existing} = item
        const alias = [capture.title, ...capture.aliases].map(titleKey)
            .map(key => identity.aliases.find(alias => key === titleKey(alias.title))).find(Boolean) ?? identity.aliases[0]
        const credits = (identity.publication.editionDetails?.creatorCredits ?? []).filter(({name, role}) =>
            Buffer.byteLength(name) <= 120 && (!role || Buffer.byteLength(role) <= 64)).slice(0, 4)
        const compact = {kind:identity.kind, title:identity.title, externalRefs:identity.externalRefs,
            aliases:alias ? [alias] : [], publication:{references:identity.publication.references,
                ...(credits.length && {editionDetails:{creatorCredits:credits, creators:[...new Set(credits.map(({name}) => name))]}})}}
        return {view, selection:{choiceId, source, item:{identity:compact, existing}}}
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
            !serialComic(media, capture.medium)) throw changed()
        return media
    }
    return Resolution.resolveDecision(owner, termsFor(capture, true), {state:'single', source, item}, session)
}

async function persist({owner, device, capture, decision, previous, save}) {
    return Companion.runReadingCapture(owner, device, async ({context, tracking, editTracking, linkTracking}) => {
        const {session} = context
        const filter = {owner, sourceKey:capture.sourceKey}
        const stored = await ReadingRecovery.findOne(filter).session(session).lean()
        const current = stored && tracking.get(String(stored.trackingId))
        if (stored && !current) throw changed()
        if (previous && (!current || String(current.resourceId) !== previous.trackingId ||
            current.value.media.id !== previous.mediaId || !current.value.media.provisional)) throw changed()

        const privateCapture = mergeCapture(stored?.capture, captureSource(capture))
        if (decision.state === 'keep') {
            const outcome = {state:'tentative', reason:'kept-private', mediaId:previous.mediaId, trackingId:previous.trackingId}
            await save({outcome}, session)
            return outcome
        }

        let entity
        const alreadyLinked = current && !current.value.media.provisional
        if (alreadyLinked) entity = await Catalog.byId(null, current.value.media.id, session)
        else if (decision.state === 'bound') throw changed()
        else if (decision.state === 'select') entity = await selectedEntity(owner, capture, decision.selection, session)
        else if (decision.state === 'single') entity = await Resolution.resolveDecision(owner, termsFor(capture, true), decision, session)
        else if (current) entity = await Catalog.byId(owner, current.value.media.id, session)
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
        if (current && !multiple && current.value.media.id !== target.id) {
            const linked = await linkTracking(context, {id:trackingId, mediaId:target.id, baseRevision:current.sequence, patch:{}},
                current, tracking, async (_media, duplicate) => {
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
                const item = await editTracking(context, {baseRevision:0, patch:{status:'planning', completedChapter, resumeChapter}}, null, target)
                trackingId = item.id
            }
        }
        if (!stored || trackingId !== String(stored.trackingId) || !isDeepStrictEqual(stored.capture, privateCapture)) {
            await ReadingRecovery.updateOne(filter, {$set:{trackingId, capture:privateCapture}}, {upsert:true, session})
        }
        const review = target.provisional && (multiple || ['review', 'private'].includes(decision.state))
        const choices = review && !multiple ? reviewChoices(decision, capture) : []
        const reason = multiple ? 'duplicate-tracking' : decision.reason ?? (review ? 'multiple-candidates' : 'no-catalog-match')
        const outcome = {state:target.provisional ? review ? 'review' : 'tentative' : 'linked', trackingId, mediaId:target.id,
            ...(target.provisional && {reason}),
            ...(review && {choices:choices.map(choice => choice.view)})}
        if (review && current) {
            await MaintainerReview.updateOne({owner, trackingId, state:'pending'}, {$set:{state:'superseded'}}, {session})
        }
        if (outcome.state === 'tentative' && decision.confirmedEmptyProviders?.length) {
            const currentCatalog = await Resolution.shared(owner, termsFor(capture, true), session)
            if (currentCatalog.state !== 'miss') throw changed()
            const {title, aliases, medium} = capture
            await MaintainerReview.updateOne({trackingId}, {$setOnInsert:{owner, provisionalId:target.id,
                title, aliases, medium, providers:decision.confirmedEmptyProviders}}, {session, upsert:true})
        }
        await save({outcome, ...(review && {choices:choices.map(choice => choice.selection)})}, session)
        return outcome
    })
}

module.exports = {decide, persist}
