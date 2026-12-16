const Connector = require('../providers/readingCatalog')
const Cooldown = require('../models/readingProviderCooldown')
const {sameTitle, serialComic} = require('../utils/readingTitle')

function configuredProviders(env = process.env) {
    const configured = [...new Set((env.OMNILIST_READING_BATCH_PROVIDERS ?? '').split(',')
        .map(name => name.trim().toUpperCase()).filter(name => ['KITSU', 'MANGAUPDATES'].includes(name)))]
    if (env.OMNILIST_READING_BATCH_ANILIST_AUTHORIZED === '1') configured.unshift('ANILIST')
    return configured
}

async function providerSearch(title, provider) {
    const blocked = await Cooldown.findOne({_id:provider, until:{$gt:new Date()}}).lean()
    if (blocked) return {state:blocked.state, retryAfter:Math.max(1, Math.ceil((+blocked.until - Date.now()) / 1000))}
    const response = provider === 'ANILIST' ? await Connector.lookupAuthorizedAniList(title)
        : await Connector.lookupReadingProviders({title, providers:[provider]}, {includeAllReturned:true})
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
    const configuration = 'title-first-v3|' + providers.join(',')
    const [title,...aliases] = names
    const searchable = [{name:title, primary:true}, ...aliases.map(name => ({name, primary:false}))].filter(({name}) => name.length <= 180)
    const job = providers.flatMap(provider => searchable.map(term => ({provider,...term})))
    const resume = lookup?.configuration === configuration ? lookup : {next:0, allEmpty:true, incomplete:searchable.length !== names.length}
    let {allEmpty,incomplete} = resume
    const alternates = new Map(resume.alternates)
    for (let index = resume.next; index < job.length; index++) {
        const {provider,name,primary} = job[index]
        if (Date.now() >= deadline) return {state:'deferred', reason:'provider-budget', retryAfter:1}
        const response = await providerSearch(name, provider)
        if (!['candidates', 'unmatched', 'incomplete'].includes(response.state)) {
            return {state:'deferred', reason:response.state, retryAfter:response.retryAfter}
        }
        incomplete ||= response.state === 'incomplete'
        allEmpty &&= response.state === 'unmatched' && response.candidates?.length === 0 && response.providers?.some(result =>
            result.provider === provider && result.state === 'unmatched') === true
        const candidates = primary ? new Map() : alternates
        for (const item of response.candidates ?? []) {
            if (item.provider !== provider || !serialComic(item) || !sameTitle(item, name) ||
                (explicit && !sameTitle(item, explicit))) continue
            const identity = connectorIdentity(item)
            if (!identity) {
                incomplete = true
                continue
            }
            const matches = await findExisting(identity)
            const [existing] = matches
            if (matches.length > 1 || (existing && !serialComic(existing, item.kind))) {
                return {state:'review', items:[], reason:'catalog-identity-conflict', source:'connector'}
            }
            const key = existing ? String(existing._id) : identity.externalRefs[0].key
            if (!candidates.has(key)) candidates.set(key, {...item, identity, existing:existing && {
                _id:String(existing._id), identityRevision:existing.identityRevision,
            }})
        }
        const lastTerm = job[index + 1]?.provider !== provider
        if (primary || lastTerm) {
            const decision = compare([...candidates.values()],terms)
            if (decision.state === 'review' || decision.state === 'single') return {...decision,source:'connector'}
        }
        if (lastTerm) alternates.clear()
        if (checkpoint) await checkpoint({configuration,next:index + 1,allEmpty,incomplete,
            ...(alternates.size && {alternates:[...alternates]})})
    }
    if (incomplete) return {state:'miss', reason:'incomplete', source:'connector'}
    return {state:'miss', reason:allEmpty ? 'no-catalog-match' : 'no-compatible-edition', source:'connector',
        ...(allEmpty && {confirmedEmptyProviders:providers})}
}

module.exports = {fallback, configuredProviders}
