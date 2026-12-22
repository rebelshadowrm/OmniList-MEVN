const Connector = require('../providers/readingCatalog')
const Snapshot = require('../providers/readingSnapshot')
const Cooldown = require('../models/readingProviderCooldown')
const {names:catalogNames, sameTitle, serialComic, titleKey} = require('../utils/readingTitle')

function configuredProviders(env = process.env) {
    const configured = [...new Set((env.OMNILIST_READING_BATCH_PROVIDERS ?? '').split(',')
        .map(name => name.trim().toUpperCase()).filter(name => ['KITSU', 'MANGAUPDATES'].includes(name)))]
    if ((env.OMNILIST_READING_BATCH_PROVIDERS ?? '').split(',').some(name=>name.trim().toUpperCase()==='MANGABAKA')) {
        configured.push('MANGABAKA')
    }
    if (env.OMNILIST_READING_BATCH_ANILIST_AUTHORIZED === '1') configured.unshift('ANILIST')
    return configured
}

// Repeat appearances only prioritize which full records to read. Never choose a work by frequency.
function detailIds(leads) {
    const rows = [...leads]
    if (rows.length <= 4) return rows.map(([id]) => id)
    const repeated = rows.filter(([,keys]) => keys.length >= 2)
    return repeated.length <= 4 ? repeated.map(([id]) => id) : []
}

// A crowded search page is sometimes indexed by a translation omitted from
// its summary. A unique local work can nominate which public detail to read.
// Never import its ID or synonym list into that provider's evidence.
function detailPlan(leads, titles, names) {
    const ids = detailIds(leads)
    if (ids.length || !titles.size) return ids
    const works = new Map()
    for (const name of names) {
        const local = Snapshot.lookup(name)
        if (local.state === 'incomplete') return []
        for (const item of local.candidates) {
            if (serialComic(item) && sameTitle(item,name)) works.set(item.externalId,titleKey(item.title))
        }
        if (works.size > 1) return []
    }
    if (!works.size) return []
    const [title] = works.values()
    const matches = [...titles].filter(([,key]) => key === title)
    return matches.length <= 4 ? matches.map(([id]) => id) : []
}

async function providerSearch(title, provider, recordId) {
    if (provider === 'MANGABAKA') return Snapshot.lookup(title)
    const blocked = await Cooldown.findOne({_id:provider, until:{$gt:new Date()}}).lean()
    if (blocked) return {state:blocked.state, retryAfter:Math.max(1, Math.ceil((+blocked.until - Date.now()) / 1000))}
    const response = recordId ? await Connector.readReadingProviderRecord({provider,externalId:recordId})
        : provider === 'ANILIST' ? await Connector.lookupAuthorizedAniList(title)
        : await Connector.lookupReadingProviders({title, providers:[provider]}, {includeAllReturned:true})
    if (recordId && response.state === 'candidate') return {state:'candidates', candidates:[response.candidate]}
    const providerResult = response.providers?.find(value => value.provider === provider)
    if (['candidates', 'unmatched'].includes(response.state)) return response
    const state = providerResult?.state ?? response.state
    if (state === 'incomplete') return {...response, state}
    const retryAfter = providerResult?.retryAfter ?? response.retryAfter
    if (['blocked', 'authentication_required', 'rate_limited'].includes(state) && Number.isFinite(retryAfter)) {
        await Cooldown.updateOne({_id:provider}, {$max:{until:new Date(Date.now() + Math.max(1, retryAfter) * 1000)},
            $set:{state}}, {upsert:true, writeConcern:{w:'majority'}})
    }
    return {state, retryAfter}
}

async function fallback(terms, {names, explicit}, {connectorIdentity, compare, findExisting}, {lookup, checkpoint} = {}) {
    const providers = configuredProviders()
    if (!providers.length) return {state:'deferred', reason:'providers-disabled'}
    const deadline = Date.now() + 10_000
    const details = process.env.OMNILIST_READING_BATCH_MANGAUPDATES_DETAILS === '1' && providers.includes('MANGAUPDATES')
    const snapshot = providers.includes('MANGABAKA')
    const configuration = 'title-first-v3|' + providers.join(',') + (details ? '|associated-1' : '') +
        (snapshot ? '|' + (process.env.OMNILIST_MANGABAKA_SHA256 ?? 'missing') : '')
    const [title,...aliases] = names
    const sourceNames = new Set(names.map(titleKey).filter(Boolean))
    const termsToTry = [{name:title, primary:true}, ...aliases.map(name => ({name, primary:false}))]
    const searchable = termsToTry.filter(({name}) => name.length <= 180)
    const job = providers.filter(p => p !== 'MANGABAKA').flatMap(provider => searchable.map(term => ({provider,...term})))
    const resume = lookup?.configuration === configuration ? lookup : {next:0, allEmpty:true, incomplete:providers.some(p=>p !== 'MANGABAKA') && searchable.length !== names.length}
    let {allEmpty,incomplete} = resume
    const alternates = new Map(resume.alternates)
    const leads = new Map(resume.leads)
    const leadTitles = new Map(resume.leadTitles)
    let detailQueue = resume.detailQueue
    const searches = job.length
    // Reconstruct the same suffix from persisted leads before resuming a partially
    // processed detail or local-catalog round. Do not replay earlier requests.
    const addFallbacks = () => {
        if (details) {
            detailQueue ??= detailPlan(leads,leadTitles,names)
            for (const recordId of detailQueue) job.push({provider:'MANGAUPDATES',recordId})
        }
        if (snapshot) for (const term of termsToTry) job.push({provider:'MANGABAKA',...term})
    }
    if (resume.next >= searches) addFallbacks()
    for (let index = resume.next; index < job.length; index++) {
        const {provider,name,primary,recordId} = job[index]
        if (Date.now() >= deadline) return {state:'deferred', provider, reason:'provider-budget', retryAfter:1}
        const response = await providerSearch(name, provider, recordId)
        if (!['candidates', 'unmatched', 'incomplete'].includes(response.state)) {
            return {state:'deferred', provider, reason:response.state, retryAfter:response.retryAfter}
        }
        incomplete ||= response.state === 'incomplete'
        allEmpty &&= response.state === 'unmatched' && response.candidates?.length === 0 && response.providers?.some(result =>
            result.provider === provider && result.state === 'unmatched') === true
        const primaryMatches = primary ? new Map() : null
        for (const item of response.candidates ?? []) {
            if (item.provider !== provider || !serialComic(item)) continue
            if (details && !recordId && provider === 'MANGAUPDATES' && /^[1-9]\d{0,17}$/.test(item.externalId)) {
                const keys = leads.get(item.externalId) ?? []
                const key = titleKey(name)
                if (key && !keys.includes(key) && keys.length < 2) keys.push(key)
                leads.set(item.externalId,keys)
                if (snapshot) leadTitles.set(item.externalId,titleKey(item.title))
            }
            // The term that retrieved a work need not be the one the two title sets share.
            // Keep alternate-only matches for the whole provider round, including after resume.
            if (recordId && item.externalId !== recordId) continue
            if (!catalogNames(item).some(value => sourceNames.has(titleKey(value)))) continue
            const candidates = primary && sameTitle(item, title) ? primaryMatches : alternates
            if (explicit && !sameTitle(item, explicit)) continue
            const identity = connectorIdentity(item)
            if (!identity) {
                incomplete = true
                continue
            }
            const matches = await findExisting(identity)
            const [existing] = matches
            // The exact provider ID shares a namespace across regional comic
            // labels. Only reuse a unique existing serial comic.
            if (matches.length > 1 || (existing && !serialComic(existing))) {
                return {state:'review', items:[], reason:'catalog-identity-conflict', source:'connector'}
            }
            const key = existing ? String(existing._id) : identity.externalRefs[0].key
            if (!candidates.has(key)) candidates.set(key, {...item, identity, existing:existing && {
                _id:String(existing._id), identityRevision:existing.identityRevision,
            }})
        }
        const lastTerm = job[index + 1]?.provider !== provider
        for (const candidates of [primaryMatches, lastTerm && alternates]) {
            if (!candidates?.size) continue
            const decision = compare([...candidates.values()],terms)
            if (decision.state === 'review' || decision.state === 'single') return {...decision,source:'connector'}
        }
        if (lastTerm) alternates.clear()
        if (index + 1 === searches) addFallbacks()
        if (checkpoint) await checkpoint({configuration,next:index + 1,allEmpty,incomplete,
            ...(detailQueue ? {detailQueue} : {
                ...(leads.size && {leads:[...leads]}),
                ...(leadTitles.size && {leadTitles:[...leadTitles]}),
            }),
            ...(alternates.size && {alternates:[...alternates]})})
    }
    if (incomplete) return {state:'miss', reason:'incomplete', source:'connector'}
    return {state:'miss', reason:allEmpty ? 'no-catalog-match' : 'no-compatible-edition', source:'connector',
        ...(allEmpty && {confirmedEmptyProviders:providers})}
}

module.exports = {fallback, configuredProviders, detailIds}
