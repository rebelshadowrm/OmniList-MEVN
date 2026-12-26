const {createHash, randomUUID} = require('node:crypto')
const {isDeepStrictEqual} = require('node:util')
const Catalog = require('./companionCatalog')
const Companion = require('./companion')
const Resolution = require('./readingResolution')
const Providers = require('./readingBatchProviders')
const Item = require('../models/mediaListItem')
const Entity = require('../models/catalogEntity')
const MaintainerReview = require('../models/readingMaintainerReview')
const {ReadingRecovery} = require('../models/companion')
const {saveObservations} = require('./readingObservations')
const {ApiError} = require('../utils/companionInput')
const {publicText, serialComic, comics} = require('../utils/readingTitle')
const {chapterNumber, splitBoundary} = require('../utils/readingPosition')
const {validateSeriesObservation} = require('../utils/readingBatchInput')
const {positionMatches,readerRoute,readerUrl,catalogUrl} = require('../utils/readerLocation')

function multiplePublisherScopes(synopsis) {
    const section = /\*\*original (?:webtoon|comic|manga):\*\*\s*([^]*?)(?:\*\*|$)/iu.exec(synopsis ?? '')?.[1]
    const scopes = section?.match(/\b(?:s|season\s*)\d+(?:[-–]\d+)?\s*:/giu)
    return new Set(scopes?.map(scope => scope.match(/\d+(?:[-–]\d+)?/u)[0])).size > 1
}

function termsFor(capture, allowProviders) {
    // Combined feeds can list sequels as aliases. They are not names of part one.
    return {title:capture.title, aliases:multiplePublisherScopes(capture.synopsis) ? [] : capture.aliases,
        creators:capture.creators, synopsis:capture.synopsis, kind:capture.medium, allowProviders,
        rankMetadata:true, includeAllChoices:true}
}

function splitDecision(capture, decision) {
    const labels = [capture.progress?.resumeChapter,capture.progress?.completedChapter,
        ...(capture.source.observations ?? []).map(event => event.resumeChapter)].filter(Boolean)
    const root = capture.source.series && new URL(capture.source.resumeUrl).pathname.replace(/\/$/,'') === '/' + capture.source.series
    const reason = decision.state === 'single' && (labels.length || root) ?
        splitBoundary(decision.item, labels) : 'mixed-source'
    return reason ? {state:'private',reason,source:decision.source} : decision
}
const changed = () => new ApiError(409, 'reading_resolution_changed', 'Read the current catalog choices before linking this source.')

async function decide(owner, capture, allowProviders, {localOnly = false, lookup, checkpoint} = {}) {
    const existing = await ReadingRecovery.findOne({owner, sourceKey:capture.sourceKey}).select('trackingId resolution').lean()
    if (existing?.resolution === 'separate') return {state:'separate'}
    if (existing && (!existing.resolution || existing.resolution === 'identified')) {
        const item = await boundMedia(owner, existing.trackingId)
        if (item) return {state:'bound'}
    }
    const terms = termsFor(capture, allowProviders)
    const local = await Resolution.shared(owner, terms)
    const split = multiplePublisherScopes(capture.synopsis)
    if (split && (local.state !== 'miss' || !allowProviders || capture.progress?.resumeChapter ||
        capture.progress?.completedChapter || capture.source.observations?.some(event => event.resumeChapter))) {
        // Only an attributed series total can bound an already-started combined feed.
        return splitDecision(capture, local)
    }
    if (local.state !== 'miss') return local
    if (!allowProviders) return {...local, reason:'providers-not-requested'}
    if (localOnly && Providers.configuredProviders().length) return {state:'needs-provider'}
    const result = await Providers.fallback(terms, Resolution.termsFor(terms), {
        compare:Resolution.compareCatalog, connectorIdentity:Resolution.connectorIdentity,
        findExisting:identity => Catalog.exact(null, {externalRefs:identity.externalRefs}, null, true),
    }, {lookup, checkpoint})
    return split && result.state !== 'deferred' ? splitDecision(capture, result) : result
}

async function boundMedia(owner, trackingId) {
    const item = await Item.findOne({_id:trackingId, user:owner}).select('catalogEntityId +mediaIdentityId').lean()
    const id = item?.catalogEntityId ?? item?.mediaIdentityId
    return id && Catalog.byId(null, id, null)
}

function validPosition(capture, stored) {
    const {source,progress}=capture
    if (!positionMatches(source.resumeUrl,progress?.resumeChapter,source)) return false
    if (!stored) return true
    const prior=stored.capture
    if (catalogUrl(prior.resumeUrl) || catalogUrl(prior.origin)) return false
    if (prior.resumeUrl===source.resumeUrl) return true
    const series=prior.series??readerRoute(readerUrl(prior.resumeUrl))?.series
    return Boolean(series && positionMatches(source.resumeUrl,progress.resumeChapter,{...prior,series}))
}

// Series-only saves have no position to replace. Permit a first chapter
// only for the exact same reader and series, never a second edition.
function firstChapter(capture,stored) {
    const prior=stored?.capture
    if (!prior||prior.resumeChapter!=null||prior.progress?.resumeChapter!=null||!validPosition(capture,stored)) return false
    const page=readerRoute(readerUrl(prior.resumeUrl))
    const chapter=readerRoute(readerUrl(capture.source.resumeUrl))
    return Boolean(page&&!page.chapter&&chapter?.chapter&&page.landing===chapter.landing)
}

// A known reader can acquire more chapter links while its catalog entry is
// incomplete. This is never permission to change the selected edition or place.
function additionalPositions(capture,stored,decision) {
    const prior=stored?.capture
    if (!prior || !['not-searched','no-match'].includes(stored.resolution) || stored.splitSource ||
        stored.reviewBatchId || decision.state!=='miss' || multiplePublisherScopes(capture.synopsis) ||
        !prior.series || prior.series!==capture.source.series || prior.origin!==capture.source.origin ||
        (prior.pattern??null)!==(capture.source.chapterPattern??null) || !capture.source.observations?.length ||
        !positionMatches(prior.resumeUrl,prior.resumeChapter??prior.progress?.resumeChapter,prior)) return false
    return validPosition(capture,stored) && capture.source.observations.every(event=>
        positionMatches(event.resumeUrl,event.resumeChapter,prior))
}

// A preview never consults external providers, creates an intake page or edits
// an account. Fetch the matching catalog set and current bindings once per chunk.
async function previewMatches(owner,captures) {
    const terms = captures.map(c=>termsFor(c,false))
    const names = [...new Set(terms.flatMap(t=>Resolution.termsFor(t).names))]
    const [catalog,sources] = await Promise.all([
        Catalog.searchSharedComics(names,null,{includeAllChoices:true}),
        ReadingRecovery.find({owner,sourceKey:{$in:captures.map(c=>c.sourceKey)}})
            .select('sourceKey trackingId mediaId resolution sourceRevision splitSource reviewBatchId capture.resumeUrl capture.series capture.origin capture.pattern capture.resumeChapter capture.progress.resumeChapter').lean(),
    ])
    const [matches,tracks] = await Promise.all([
        Promise.all(terms.map(t=>Resolution.shared(owner,t,null,catalog))),
        Item.find({user:owner,mediaType:{$in:comics}})
            .select('catalogEntityId +mediaIdentityId').lean(),
    ])
    const current = new Map(sources.map(s=>[s.sourceKey,s]))
    const byId = new Map(tracks.map(t=>[String(t._id),String(t.catalogEntityId??t.mediaIdentityId)]))
    const byWork = new Map()
    for (const [trackingId,id] of byId) {
        if (!byWork.has(id)) byWork.set(id,[])
        byWork.get(id).push(trackingId)
    }
    // A verified owner choice has precedence over a new title search. Include
    // editions whose canonical titles no longer match the reader's title.
    const ids = sources.flatMap(s=>byId.get(String(s.trackingId))??[]).filter(id=>/^[0-9a-f]{24}$/.test(id))
    const bound = ids.length ? await Entity.find({_id:{$in:ids},kind:{$in:comics},provisionalOwner:null,
        mergedInto:null})
        .select('title overrides.title identityRevision workState kind publication.format snapshot.format').lean() : []
    const bindings = new Map(bound.filter(work=>work.workState!=='details-under-review'&&serialComic(work)).map(work=>[String(work._id),work]))
    const incomplete = new Map(bound.filter(work=>work.workState==='details-under-review').map(work=>[String(work._id),work]))
    const rows=captures.map((capture,i)=>{
        const {sourceKey}=capture
        const stored=current.get(sourceKey),decision=matches[i]
        const hold=(reason,state='held')=>({sourceKey,state,reason})
        if (!validPosition(capture,stored)) return hold('invalid-position')
        if (stored?.resolution && stored.resolution!=='identified') {
            const trackingId=String(stored.trackingId),mediaId=byId.get(trackingId),work=incomplete.get(mediaId)
            if (work && String(stored.mediaId)===mediaId && byWork.get(mediaId)?.length===1 &&
                additionalPositions(capture,stored,decision)) {
                // Older clients still see a held catalog match.
                return {...hold(stored.resolution),positions:{sourceKey,mediaId,trackingId,positionsOnly:true,
                    mediaRevision:work.identityRevision??0,sourceRevision:stored.sourceRevision??0}}
            }
            if (['not-searched','no-match'].includes(stored.resolution)&&decision.state==='miss'&&firstChapter(capture,stored)) {
                return hold('no-catalog-match','unmatched')
            }
            return hold(stored.resolution,stored.resolution==='ambiguous'?'ambiguous':'held')
        }
        if (stored) {
            const trackingId=String(stored.trackingId),mediaId=byId.get(trackingId),work=bindings.get(mediaId)
            if (!work || stored.mediaId && String(stored.mediaId)!==mediaId || byWork.get(mediaId).length!==1) return hold('source-changed')
            return {sourceKey,state:'ready',trackingId,mediaId,mediaRevision:work.identityRevision??0,
                title:work.overrides?.title||work.title,sourceRevision:stored.sourceRevision??0}
        }
        if (decision.state==='review') return hold(decision.reason??'multiple-candidates',decision.items?.length>=2?'ambiguous':'held')
        if (decision.state!=='single') return hold('no-catalog-match','unmatched')
        if (multiplePublisherScopes(capture.synopsis) && splitDecision(capture,decision).state!=='single') return hold('mixed-source')
        const {id:mediaId,revision:mediaRevision,title,workState}=decision.item
        const tracked=byWork.get(mediaId)??[]
        if (workState==='details-under-review' || tracked.length>1) return hold('identity-review')
        const trackingId=tracked[0]??null
        return {sourceKey,state:'ready',mediaId,mediaRevision,title,trackingId,sourceRevision:0}
    })
    return {ownerId:String(owner),rows}
}

function captureSource(capture) {
    const {source, progress = {}} = capture
    return {title:capture.title, origin:source.origin, resumeUrl:source.resumeUrl,
        ...(source.seriesUrl && {seriesUrl:source.seriesUrl}),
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
    if ((date && date >= (capture.progress.observedAt ?? '')) ||
        (previous.chosenAt && previous.chosenAt >= (capture.progress.observedAt ?? '')) ||
        (previous.resumeUrl && !capture.progress.observedAt)) {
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

// A redirect can reveal a higher position after the first batch was sent.
// Only a continuation of an unchanged import may advance the private pointer.
function laterObservation(stored, current, capture, importId) {
    if (stored.importTrackingRevision !== current.sequence ||
        !importId && (stored.sourceRevision !== 1 || stored.capture.resumeUrl !== capture.source.resumeUrl) ||
        stored.capture.progress?.observedAt || capture.progress?.observedAt ||
        (stored.capture.resumeChapter ?? null) !== current.value.resumeChapter) return
    const prior = current.value.resumeChapter
    const numberOf=label=>chapterNumber(importId ? label?.replace(/^[a-z0-9]{8}-(?=ch(?:apter)?-)/i,'') : label)
    let highest = prior == null ? -1 : numberOf(prior)
    if (highest === null) return
    let best
    for (const event of capture.source.observations ?? []) {
        if (event.resumeChapter == null) continue
        const number = numberOf(event.resumeChapter)
        if (number === null) return
        if (number > highest) {
            highest = number
            best = event
        } else if (number === highest && best && event.resumeUrl !== best.resumeUrl) return
    }
    return best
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
    if (decision.state === 'separate' || decision.state==='new-page') return 'separate'
    if (review) return 'ambiguous'
    if (decision.state === 'deferred') {
        return decision.reason === 'authentication_required' ? 'authentication-required' :
            ['incomplete','partial','provider-title-length','fixture_missing','fixture_incomplete'].includes(decision.reason) ? 'incomplete' : 'retryable'
    }
    return decision.confirmedEmptyProviders?.length ? 'no-match' :
        decision.reason === 'providers-not-requested' ? 'not-searched' : 'incomplete'
}

async function persist({owner, device, batchId, importId, resolveTicket, capture, decision, previous, save, savedWorkRevision, retryAt, evidenceRevision, deferredBinding, expected},
    run = apply => Companion.runReadingCapture(owner, device, apply, savedWorkRevision === 1)) {
    return run(async ({context, tracking, loadTracking, editTracking, linkTracking}) => {
        const {session} = context
        const filter = {owner, sourceKey:capture.sourceKey}
        const stored = await ReadingRecovery.findOne(filter).session(session).lean()
        if (catalogUrl(capture.source.resumeUrl) || stored && catalogUrl(stored.capture?.resumeUrl)) throw changed()
        if (expected && (expected.sourceKey!==capture.sourceKey || !validPosition(capture,stored) ||
            (stored?.sourceRevision??0)!==expected.sourceRevision ||
            !expected.positionsOnly && !['single','bound'].includes(decision.state) ||
            stored && String(stored.trackingId)!==expected.trackingId)) throw changed()
        if (stored) await loadTracking?.({_id:stored.trackingId})
        const current = stored && tracking.get(String(stored.trackingId))
        if (stored && (!current || stored.mediaId && String(stored.mediaId)!==current.value.media.id)) throw changed()
        if (resolveTicket && stored) throw changed()
        if (importId && !stored && ['review','private'].includes(decision.state)) {
            // A ticket carries the capture until the user chooses a page.
            // No placeholder media or user list item is needed here.
            const choices=reviewChoices(decision)
            const outcome={state:'review',ticket:true,resolution:'ambiguous',evidenceRevision,
                reason:decision.reason??'multiple-candidates',choicesComplete:decision.choicesComplete!==false,
                choices:choices.map(({view})=>({choiceId:view.choiceId,...(view.mediaId&&{mediaId:view.mediaId}),
                    evidence:{kind:view.medium,title:view.title,aliases:view.aliases??[],creators:view.creators??[],
                        format:view.format,synopsis:view.synopsis}}))}
            await save({outcome,choices:choices.map(choice=>choice.selection)},session)
            return outcome
        }
        if (expected?.positionsOnly) {
            if (savedWorkRevision!==1 || !current || previous || !additionalPositions(capture,stored,decision) ||
                current.value.media.id!==expected.mediaId || String(stored.mediaId)!==expected.mediaId) throw changed()
            const entity = await Catalog.byId(null,expected.mediaId,session)
            if (!entity || String(entity._id)!==expected.mediaId || entity.workState!=='details-under-review' ||
                (entity.identityRevision??0)!==expected.mediaRevision || !comics.includes(entity.kind)) throw changed()
            const {trackingId,mediaId,sourceKey}=expected
            for (const event of capture.source.observations) validateSeriesObservation(event,stored.capture)
            await saveObservations(owner,sourceKey,capture.source.observations,session)
            const savedItem = await Item.findOne({_id:trackingId,user:owner}).select(Companion.selected).session(session).lean()
            if (!savedItem) throw changed()
            const binding = await Companion.saveTrackingBinding(context,savedItem,entity)
            const outcome={state:'tentative',resolution:stored.resolution,reason:'no-catalog-match',trackingId,mediaId,
                saved:{...binding,sourceKey}}
            await save({outcome},session)
            return outcome
        }
        if (previous && (stored?.reviewBatchId && String(stored.reviewBatchId) !== String(batchId) || !current || String(current.resourceId) !== previous.trackingId ||
            current.value.media.id !== previous.mediaId || !(current.value.media.provisional ||
                savedWorkRevision && stored.resolution === 'ambiguous'))) throw changed()
        if (previous?.saved && savedWorkRevision && (current.sequence !== previous.saved.trackingRevision ||
            current.value.media.revision !== previous.saved.mediaRevision)) throw changed()
        // Declining both editions keeps the existing intake page and every private
        // observation. A subsequent import must not silently pair it with a rival.
        if (decision.state === 'separate' && (!savedWorkRevision || !current ||
            (previous ? stored.resolution !== 'ambiguous' || String(stored.reviewBatchId) !== String(batchId) ||
                previous.reason === 'duplicate-tracking' || current.value.media.workState !== 'details-under-review'
                : stored.resolution !== 'separate'))) throw changed()

        let privateCapture = savedWorkRevision && stored ? stored.capture : mergeCapture(stored?.capture, captureSource(capture))
        if (savedWorkRevision && stored) {
            for (const event of capture.source.observations ?? []) validateSeriesObservation(event, stored.capture)
            // Re-saving another open chapter on the same reader must retain the
            // exact URL without displacing a manually chosen position.
            if (expected && privateCapture.resumeUrl!==capture.source.resumeUrl) {
                const [position]=captureSource(capture).observations
                const history=privateCapture.observations??[]
                if (!history.some(item=>item.url===position.url && (item.displayChapter??item.chapter)===position.chapter)) {
                    privateCapture={...privateCapture,observations:[position,...history]}
                }
            }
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
        else if (decision.state === 'single') {
            // A later search can complete the same source's unedited intake page.
            // Never promote an unrelated source, a reviewed choice or a shared tracking target.
            const media = current?.value.media
            const retry = current && stored.resolution === 'retryable' &&
                deferredBinding?.mediaId === media.id && deferredBinding.trackingId === String(current.resourceId) &&
                deferredBinding.sourceKey === capture.sourceKey && deferredBinding.mediaRevision === 1
            const prior = stored?.capture
            const recheck = current && ['not-searched','incomplete','no-match'].includes(stored.resolution) &&
                prior?.title === capture.title && media.title === capture.title && prior.origin === capture.source.origin &&
                (prior.resumeUrl === capture.source.resumeUrl || prior.series && prior.series === capture.source.series)
            const eligible = savedWorkRevision && (retry || recheck) && media.revision === 1 &&
                media.workState === 'details-under-review' &&
                !await Item.exists({_id:{$ne:current.resourceId},$or:[{catalogEntityId:media.id},
                    {mediaIdentityId:media.id}]}).session(session)
            const intake = eligible ? {id:media.id,
                key:createHash('sha256').update(owner + ':' + capture.sourceKey).digest('hex')} : undefined
            entity = await Resolution.resolveDecision(owner, termsFor(capture, true), decision, session, intake)
        }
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
        await loadTracking?.({$or:[{catalogEntityId:media.id},{mediaIdentityId:media.id}]},media.id)
        const targets = [...tracking.values()].filter(entry => entry.value.media.id === media.id)
        if (expected && (media.provisional || media.workState==='details-under-review' || media.id!==expected.mediaId ||
            media.revision!==expected.mediaRevision || targets.length>1 ||
            (expected.trackingId && String(targets[0]?.resourceId)!==expected.trackingId))) throw changed()
        // A retry can now point at a second, independently edited tracking row.
        // Keep both and finish this row as review so the batch can advance.
        const collision = savedWorkRevision && current && current.value.media.id !== media.id && targets.length > 0
        // Both the deferred row and its destination must still belong to
        // untouched imports. An edit at either end makes this an owner choice.
        const reuse = decision.state==='select' && decision.reuseTrackingId
        if (reuse && (!collision || targets.length!==1 || String(targets[0].resourceId)!==reuse)) throw changed()
        const unchangedIntake = collision && targets.length === 1 &&
            current.value.media.workState === 'details-under-review' && current.value.media.revision === 1 &&
            stored.sourceRevision === 1 && stored.importTrackingRevision === current.sequence &&
            !stored.retained && !stored.enrichment &&
            await ReadingRecovery.countDocuments({owner, trackingId:current.resourceId}).session(session) === 1
        const retryAttach = unchangedIntake && decision.state==='single' && stored.resolution === 'retryable' &&
            deferredBinding?.trackingId === String(current.resourceId) && deferredBinding.trackingRevision === current.sequence &&
            deferredBinding.sourceKey === capture.sourceKey && deferredBinding.mediaId === current.value.media.id &&
            Boolean(await ReadingRecovery.exists({owner,trackingId:targets[0].resourceId,sourceRevision:1,
                importTrackingRevision:targets[0].sequence,resolution:'identified'}).session(session))
        // Only the explicitly selected, current account row may receive an
        // untouched review source. Never combine two personal histories.
        const attach = retryAttach || unchangedIntake && reuse && stored.resolution==='ambiguous' &&
            !await Item.exists({_id:current.resourceId,user:owner,$or:[{'companion.favorite':{$exists:true}},
                {'privateExactResume.resume':{$ne:null}}]}).session(session)
        const multiple = targets.length > 1 || collision && !attach
        if (multiple && decision.state === 'select') {
            throw new ApiError(409, 'duplicate_tracking', 'Review duplicate Website list entries before selecting this edition.')
        }

        let trackingId = current && String(current.resourceId)
        let importedPosition = false
        const started=importId && current?.value.status==='planning' && capture.status==='reading'
        const positionPatch=resumeChapter=>({resumeChapter,...(started && {status:'reading'})})
        if (savedWorkRevision && current && !multiple && !previous && !stored.splitSource &&
            current.value.media.id===media.id && current.value.resumeChapter==null &&
            ((expected || importId) && alreadyLinked || ['miss','separate'].includes(decision.state) && ['not-searched','no-match','separate','incomplete'].includes(stored.resolution)) &&
            firstChapter(capture,stored) &&
            !await Item.exists({_id:trackingId,user:owner,$or:[{'companion.resumeSourceKey':{$ne:null}},
                {'privateExactResume.resume':{$ne:null}}]}).session(session)) {
            const {resumeChapter}=capture.progress
            const position=captureSource(capture)
            privateCapture={...privateCapture,...position,progress:{...privateCapture.progress,...position.progress},
                observations:[...position.observations,...(privateCapture.observations??[]).filter(v=>v.url!==position.resumeUrl)]}
            await editTracking(context,{id:trackingId,baseRevision:current.sequence,patch:positionPatch(resumeChapter)},current)
            await Item.updateOne({_id:trackingId,user:owner},{$set:{'companion.resumeSourceKey':capture.sourceKey}},{session})
            importedPosition=true
        }
        if (savedWorkRevision && !importedPosition && !expected && !multiple && !stored?.splitSource &&
            (alreadyLinked || importId && current && ['miss','separate'].includes(decision.state)) && !multiplePublisherScopes(capture.synopsis)) {
            const later = laterObservation(stored, current, capture, importId)
            if (later) {
                const {resumeChapter,resumeUrl} = later
                await editTracking(context,{id:trackingId,baseRevision:current.sequence,patch:positionPatch(resumeChapter)},current)
                const original = privateCapture.observations ?? []
                privateCapture = {...privateCapture,resumeUrl,resumeChapter,progress:{...privateCapture.progress,resumeChapter},
                    observations:[{url:resumeUrl,chapter:resumeChapter,displayChapter:resumeChapter,episodeId:null,
                        availability:'unchecked'},...original]}
                importedPosition = true
            }
        }
        if (multiple && !alreadyLinked) {
            // Keep the source resumable while the owner resolves duplicate list entries.
            if (current) entity = await Catalog.byId(owner, current.value.media.id, session)
            else if (savedWorkRevision) {
                const intakeKey = createHash('sha256').update(owner + ':' + capture.sourceKey).digest('hex')
                entity = await Catalog.ensureSharedPlaceholder(placeholderInput(capture), intakeKey, session)
            } else entity =
                await Catalog.importIdentity(owner, {kind:capture.medium ?? 'MANGA', title:capture.title,
                    localKey:'browser-inventory:' + capture.sourceKey}, session)
        }
        const target = String(entity._id) === media.id ? media : await Catalog.serialize(entity, session)
        if (savedWorkRevision && !target.provisional) {
            await Catalog.fenceSharedWork(target.id, session)
            await require('./pageArchive').queueWork(target,session)
        }
        if (current && !multiple && current.value.media.id === target.id &&
            target.workState === 'identified' && current.value.media.workState === 'details-under-review') {
            await editTracking(context,{id:trackingId,baseRevision:current.sequence,patch:{}},current,target,{refreshIdentity:true})
        }
        if (current && !multiple && current.value.media.id !== target.id) {
            const linked = await linkTracking(context, {id:trackingId, mediaId:target.id, baseRevision:current.sequence, patch:{}},
                current, tracking, savedWorkRevision && !attach ? undefined : async (_media, duplicate) => {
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
                // Reading locations stay in the owner's recovery data. Shared
                // editions use the same default list visibility as other media.
                const item = await editTracking(context, {baseRevision:0, patch:{
                    visibility:target.provisional?'private':'public',status:capture.status ?? 'planning',completedChapter,resumeChapter}},
                    null, target, {publicTracking:!target.provisional})
                trackingId = item.id
                importedPosition = true
            }
        }
        if (savedWorkRevision && !multiple && (!current || attach) && targets.length === 1 && (decision.state === 'single' || importId && decision.state==='select' || reuse)) {
            const existing = targets[0]
            const prior = existing.value
            const advance = {}
            for (const field of ['resumeChapter','completedChapter']) {
                const value = privateCapture.progress[field]
                const next = chapterNumber(value)
                const before = chapterNumber(prior[field])
                if (next !== null && (prior[field] == null || before !== null && next > before)) advance[field] = value
            }
            if (importId && prior.status==='planning' && capture.status==='reading') advance.status='reading'
            // Imports only advance comparable numbers. Earlier preview-based
            // workflows additionally require their original tracking revision.
            if (!expected && !reuse && Object.keys(advance).length && (importId || await ReadingRecovery.exists({owner,trackingId,
                importTrackingRevision:existing.sequence, sourceRevision:1, resolution:'identified'}).session(session))) {
                await editTracking(context,{id:trackingId,baseRevision:existing.sequence,patch:advance},existing)
                importedPosition = true
            }
            // An existing list entry can have confirmed numeric progress but no
            // return link. Fill the empty pointer only, preserving the user's
            // score, status, visibility, progress and any earlier choice.
            if (!importedPosition && prior.resumeChapter==null && validPosition(capture) &&
                !await Item.exists({_id:trackingId,user:owner,$or:[{'companion.resumeSourceKey':{$ne:null}},
                    {'privateExactResume.resume':{$ne:null}}]}).session(session)) {
                await editTracking(context,{id:trackingId,baseRevision:existing.sequence,
                    patch:{resumeChapter:capture.progress.resumeChapter}},existing)
                await Item.updateOne({_id:trackingId,user:owner},{$set:{'companion.resumeSourceKey':capture.sourceKey}},{session})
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
        const pending = target.provisional || Boolean(savedWorkRevision && !alreadyLinked && (multiple || !['single','select'].includes(decision.state)))
        const review = pending && (multiple || ['review', 'private'].includes(decision.state))
        const resolution = savedWorkRevision ? resolutionFor(decision, pending, review) : undefined
        const reviewBatchId = review && savedWorkRevision ? batchId : null
        if (!stored || String(stored.reviewBatchId ?? '') !== String(reviewBatchId ?? '') || resolution !== stored.resolution || trackingId !== String(stored.trackingId) || !isDeepStrictEqual(stored.capture, privateCapture)) {
            const captureChanged = !stored || !isDeepStrictEqual(stored.capture, privateCapture)
            await ReadingRecovery.updateOne(filter, {$set:{trackingId,mediaId:target.id,capture:privateCapture, ...(resolution && {resolution,reviewBatchId}),
                ...(multiplePublisherScopes(capture.synopsis) && {splitSource:true})},
                ...(captureChanged && {$inc:{sourceRevision:1}})}, {upsert:true, session})
        }
        await saveObservations(owner, capture.sourceKey, capture.source.observations, session)
        const choices = review && !multiple ? reviewChoices(decision) : []
        const reason = multiple ? 'duplicate-tracking' : decision.state === 'separate' ? 'kept-separate' :
            decision.reason ?? (review ? 'multiple-candidates' : 'no-catalog-match')
        const state = !pending ? 'linked' : review ? 'review' : retryAt ? 'deferred' : 'tentative'
        const outcome = {state, trackingId, mediaId:target.id, ...(resolution && {resolution}),
            ...(pending && {reason}),
            ...(savedWorkRevision && state === 'deferred' && decision.provider && {lookupProvider:decision.provider}),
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
        if (importId) {
            outcome.associated=!review
            outcome.needsData=target.workState==='details-under-review'
        }
        const confirmedEmpty = outcome.state === 'tentative' && decision.confirmedEmptyProviders?.length
        if (current && !confirmedEmpty && (review || savedWorkRevision)) {
            await MaintainerReview.updateOne({owner, trackingId, state:'pending'}, {$set:{state:'superseded'}}, {session})
        }
        if (confirmedEmpty || importId && state==='tentative') {
            if (confirmedEmpty) {
                const currentCatalog = await Resolution.shared(owner, termsFor(capture, true), session)
                if (currentCatalog.state !== 'miss') throw changed()
            }
            const {title, aliases, medium} = capture
            await MaintainerReview.updateOne({trackingId}, {$setOnInsert:{owner, provisionalId:target.id,
                title, aliases, medium, providers:decision.confirmedEmptyProviders}}, {session, upsert:true})
            await MaintainerReview.updateOne({trackingId,state:'superseded'}, {$set:{state:'pending',
                provisionalId:target.id,title,aliases,medium,providers:decision.confirmedEmptyProviders}}, {session})
        }
        const savedItem = await Item.findOne({_id:trackingId, user:owner}).select('+companion +companionPrivate +mediaIdentityId +notes +personalTags +playedVersion +installedVersion +savedVersion')
            .session(session).lean()
        if (!savedItem) throw changed()
        const binding = await Companion.saveTrackingBinding(context, savedItem, entity)
        if (savedWorkRevision && (importedPosition || (current && !attach && stored.importTrackingRevision === current.sequence &&
            stored.sourceRevision === 1 && stored.resolution === 'retryable' && resolution === 'identified'))) {
            await ReadingRecovery.updateOne(filter,{$set:{importTrackingRevision:binding.trackingRevision}},{session})
        }
        await save({outcome:{...outcome, saved:{...binding, sourceKey:capture.sourceKey}}, retryAt,
            ...(review && {choices:choices.map(choice => choice.selection)})}, session)
        return {...outcome, saved:{...binding, sourceKey:capture.sourceKey}}
    })
}

module.exports = {decide,persist,previewMatches}
