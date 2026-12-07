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
        : await Connector.lookupReadingProviders({title, providers:[provider]})
    const providerResult = response.providers?.find(value => value.provider === provider)
    if (['candidates', 'unmatched'].includes(response.state)) return response
    const state = providerResult?.state ?? response.state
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
    const configuration = providers.join(',')
    const job = providers.flatMap(provider => names.filter(title => title.length <= 180).map(title => ({provider,title})))
    const resume = lookup?.configuration === configuration ? lookup : {next:0, allEmpty:true}
    let {allEmpty} = resume
    for (let index = resume.next; index < job.length; index++) {
            const {provider,title} = job[index]
            if (Date.now() >= deadline) return {state:'deferred', reason:'provider-budget', retryAfter:1}
            const response = await providerSearch(title, provider)
            if (!['candidates', 'unmatched'].includes(response.state)) {
                return {state:'deferred', reason:response.state, retryAfter:response.retryAfter}
            }
            allEmpty &&= response.state === 'unmatched' && response.candidates?.length === 0 && response.providers?.some(result =>
                result.provider === provider && result.state === 'unmatched') === true
            const candidates = new Map()
            for (const item of response.candidates ?? []) {
                if (item.provider !== provider || !serialComic(item, terms.kind) || !sameTitle(item, title) ||
                    (explicit && !sameTitle(item, explicit))) continue
                const identity = connectorIdentity(item)
                if (!identity) return {state:'deferred', reason:'provider-record-unavailable'}
                const matches = await findExisting(identity)
                const [existing] = matches
                if (matches.length > 1 || (existing && !serialComic(existing, terms.kind))) {
                    return {state:'review', items:[], reason:'catalog-identity-conflict', source:'connector'}
                }
                const key = existing ? String(existing._id) : identity.externalRefs[0].key
                if (!candidates.has(key)) candidates.set(key, {...item, identity, existing:existing && {
                    _id:String(existing._id), identityRevision:existing.identityRevision,
                }})
            }
            if (candidates.size) {
                const decision = compare([...candidates.values()],terms)
                if (decision.state !== 'miss') return {...decision,source:'connector'}
            }
            if (checkpoint) await checkpoint({configuration,next:index + 1,allEmpty})
    }
    if (names.some(title => title.length > 180)) return {state:'deferred', reason:'provider-title-length'}
    return {state:'miss', reason:allEmpty ? 'no-catalog-match' : 'no-compatible-edition', source:'connector',
        ...(allEmpty && {confirmedEmptyProviders:providers})}
}

module.exports = {fallback, configuredProviders}
