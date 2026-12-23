const {randomUUID} = require('node:crypto')
const Catalog = require('./companionCatalog')
const Connector = require('../providers/readingCatalog')
const {catalogRef} = require('../utils/entityRef')
const {ApiError,array,choice,invalid,shape} = require('../utils/companionInput')
const {catalogTitleLimit,comics,publicAliases,publicText,sameTitle,serialComic,titleKey} = require('../utils/readingTitle')

const tokens = new Map()
const lifetime = 10*60_000
const limit = 1024
const providers = ['KITSU','MANGAUPDATES']
const providerHosts = {KITSU:['kitsu.io'],MANGAUPDATES:['mangaupdates.com','www.mangaupdates.com','api.mangaupdates.com'],
    MANGABAKA:['mangabaka.org'], ANILIST:['anilist.co']}
const unavailable = new Set(['partial','unavailable','cooldown','blocked','rate_limited'])
const nonLatin = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const changed = () => new ApiError(409,'reading_resolution_changed','Review the reading match again.')

function request(value) {
    const body=shape(value,['sourceKey','title','aliases','kind','creators','mixedScope','allowProviders'],'reading lookup')
    if (typeof body.sourceKey!=='string'||!/^[a-f\d]{64}$/u.test(body.sourceKey)) invalid('reading source key')
    for (const flag of ['mixedScope','allowProviders']) {
        if (body[flag]!==undefined && typeof body[flag]!=='boolean') invalid(flag)
    }
    const title=publicText(body.title, catalogTitleLimit)
    const aliases=publicAliases(body.aliases ?? [], title)
    return {sourceKey:body.sourceKey,title,aliases,
        kind:body.kind===undefined?undefined:choice(body.kind,comics,'reading medium'),
        creators:body.creators===undefined?[]:array(body.creators,8,name=>publicText(name,120),'public creator names'),
        mixedScope:body.mixedScope===true,allowProviders:body.allowProviders===true}
}

function termsFor(terms) {
    if (terms.rankMetadata) {
        const names = [terms.title,...terms.aliases]
        const uploadLabel = /\s*(?:\(re[- ]?upload(?:ed)?\)|\[re[- ]?upload(?:ed)?\])\s*$/iu
        const base = terms.title.replace(uploadLabel, '').trim()
        if (base && base!==terms.title && !names.some(name => titleKey(name)===titleKey(base))) names.push(base)
        return {names}
    }
    const explicit=terms.aliases.find(alias=>titleKey(alias)===titleKey(terms.title)+' the comic')
    return {explicit,names:explicit?[explicit,...[terms.title,...terms.aliases].filter(name=>name!==explicit)]:[terms.title,...terms.aliases]}
}

function roles(value) {
    const key = titleKey(value)
    if (!key || key === 'contributor') return []
    const words = key.split(' ')
    const recognized = []
    if (words.some(word => ['writer', 'author', 'story', 'script'].includes(word))) recognized.push('writer')
    if (words.some(word => ['artist', 'illustrator', 'illustration', 'art'].includes(word))) recognized.push('artist')
    return recognized.length ? recognized : [key]
}

function creditsFor(item) {
    const details = item.publication?.editionDetails
    return item.creators?.length ? item.creators : details?.creatorCredits?.length ?
        details.creatorCredits : (details?.creators ?? []).map(name => ({name}))
}

function creditName(value) {
    const text = String(value ?? '').normalize('NFKC').trim()
    const bilingual = /^([^()]+?)\s*\(([\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}ー・ ]+)\)$/u.exec(text)
    if (bilingual && /^\p{Script=Latin}[\p{Script=Latin}\p{M} .'’_-]*$/u.test(bilingual[1].trim())) {
        const native = titleKey(bilingual[2])
        if (native) return {native, keys:[titleKey(bilingual[1]),native]}
    }
    return {keys:[titleKey(text)].filter(Boolean)}
}

function sameCredit(left, right) {
    if (left.native && right.native) return left.native === right.native
    return left.keys.some(key => right.keys.includes(key))
}

function needsAliasCheck(item, terms) {
    if (!terms.rankMetadata || !terms.aliases.length) return false
    const source = terms.creators.map(({name,role}) => ({name:creditName(name), roles:roles(role)}))
    const known = creditsFor(item).map(({name}) => creditName(name))
    const dualCredits = source.filter(credit => credit.roles.includes('writer') &&
        source.some(other => other.roles.includes('artist') && sameCredit(credit.name, other.name)))
    return dualCredits.some(credit => known.some(name => sameCredit(credit.name, name))) &&
        dualCredits.some(credit => !known.some(name => sameCredit(credit.name, name)))
}

function contradicted(item, terms) {
    const expected = new Map()
    for (const credit of terms.creators) for (const role of roles(credit.role)) {
        if (!expected.has(role)) expected.set(role,[])
        expected.get(role).push(creditName(credit.name))
    }
    return [...expected].some(([role,names]) => {
        const assigned = creditsFor(item).filter(credit => roles(credit.role).includes(role))
        return assigned.length > 0 && !assigned.some(credit => {
            const candidate = creditName(credit.name)
            return names.some(name => sameCredit(name, candidate))
        })
    })
}

function narrowByMetadata(rows, terms) {
    let aliases = rows.filter(item => terms.aliases.some(alias => sameTitle(item, alias)))
    // On an alias-only search, a short name shared by several works may drown out
    // one work with multiple uniquely identifying spellings. Never outvote a
    // separately distinguishable rival, a primary-title hit or conflicting credits.
    if (aliases.length > 1 && !rows.some(item => sameTitle(item,terms.title))) {
        const exclusive = new Map()
        for (const alias of new Set(terms.aliases.map(titleKey).filter(Boolean))) {
            const matches = aliases.filter(item => sameTitle(item,alias))
            if (matches.length === 1) exclusive.set(matches[0],(exclusive.get(matches[0]) ?? 0) + 1)
        }
        if (exclusive.size === 1 && [...exclusive.values()][0] > 1) aliases = [...exclusive.keys()]
    }
    const nameOnly = [], byRole = []
    for (const item of rows) {
        const credits = creditsFor(item)
        for (const input of terms.creators) {
            const name = creditName(input.name)
            const expected = roles(input.role)
            for (const credit of credits) {
                if (!sameCredit(name, creditName(credit.name))) continue
                const assigned = roles(credit.role)
                if (expected.length && assigned.length) {
                    if (expected.some(role => assigned.includes(role))) byRole.push(item)
                } else nameOnly.push(item)
            }
        }
    }
    const groups = [aliases, byRole.length ? byRole : nameOnly].filter(group => group.length)
    const supported = groups.length ? rows.filter(item => groups.every(group => group.includes(item))) : []
    const synopsis = titleKey(terms.synopsis)
    // Preserve all plausible choices when title and credit evidence disagree.
    if (!supported.length && groups.length) return rows
    const remaining = supported.length ? supported : rows
    if (remaining.length > 1 && synopsis.length >= 60) {
        const exact = remaining.filter(item => titleKey(item.synopsis ?? item.publication?.editionDetails?.description) === synopsis)
        if (exact.length === 1) return exact
    }
    return remaining
}

function compare(rows,terms) {
    if (terms.mixedScope) return {state:'private',reason:'mixed-source'}
    if (!rows.length) return {state:'miss'}
    if (rows.length===1) return {state:'single',item:rows[0]}
    if (terms.rankMetadata) {
        const compatible = rows.filter(item => !contradicted(item,terms))
        if (!compatible.length) return review(rows, 'conflicting-credits', terms)
        const remaining = compatible.length===1 ? compatible : narrowByMetadata(compatible, terms)
        return remaining.length===1 ? {state:'single', item:remaining[0]} : review(remaining, undefined, terms)
    }
    const creatorKeys=values=>new Set(values.flatMap(value=>{
        const key=titleKey(value.name??value)
        return [key,key.split(' ').reverse().join(' ')]
    }).filter(Boolean))
    const sourceCreators=creatorKeys(terms.creators)
    const native=terms.aliases.filter(name=>nonLatin.test(name))
    // Positive metadata can break a genuine tie. Missing fields don't count against a title.
    const supported=rows.filter(item=>{
        const creators=[...(item.publication?.editionDetails?.creators??[]),...(item.creators??[]).map(value=>value.name??value)]
        return creators.some(name=>sourceCreators.has(titleKey(name))) && native.some(name=>sameTitle(item,name))
    })
    if (supported.length===1) return {state:'single',item:supported[0]}
    return review(rows, undefined, terms)
}

function compareCatalog(rows, terms) {
    rows = rows.filter(item => serialComic(item))
    if (terms.rankMetadata && rows.length > 1) {
        const source = terms.creators.map(({name,role}) => ({name:creditName(name), roles:roles(role)}))
        const supported = rows.map(item => {
            const credits = creditsFor(item).map(({name,role}) => ({name:creditName(name), roles:roles(role)}))
            const matches = new Set(source.flatMap((credit,index) => credits.some(other =>
                credit.roles.some(role => other.roles.includes(role)) && sameCredit(credit.name, other.name)) ? [index] : []))
            return {item,matches}
        }).filter(({matches}) => matches.size)
        // Two exact-title comics with distinct credited teams are real choices.
        // A reader's medium label cannot settle which team's work supplied its chapters.
        const rivals = supported.filter(({matches}) => supported.some(({matches:other}) =>
            other.size && ![...matches].some(index => other.has(index))))
        if (rivals.length > 1) return review(rivals.map(({item}) => item), 'conflicting-credits', terms)
    }
    // Regional labels are inconsistent across comic catalogs. Keep exact
    // title/alias hits across those labels, including real homonyms, while
    // retaining explicit credit contradictions and excluding prose above.
    const names = terms.rankMetadata && terms.title ? termsFor(terms).names : []
    const compatible = rows.filter(item => serialComic(item,terms.kind) ||
        names.some(name => sameTitle(item,name)) && !contradicted(item,terms))
    return compare(compatible,terms)
}

function review(rows, reason, terms) {
    if (terms?.includeAllChoices || rows.length <= 4) return {state:'review', items:rows, ...(reason && {reason})}
    return {state:'review', items:[], reason:'more-candidates', candidateCount:rows.length, choicesComplete:false}
}

async function shared(owner,terms,session=null,prefetched) {
    if (terms.mixedScope) return {state:'private',reason:'mixed-source',source:'omnilist'}
    const scope=termsFor(terms)
    const collected=new Map()
    const [first,...alternate] = scope.names
    for (const query of [[first],alternate].filter(terms => terms.length)) {
        const {matches,truncated}=prefetched ?? await Catalog.searchSharedComics(query,session,{includeAllChoices:terms.includeAllChoices})
        if (truncated) return {state:'review',items:[],reason:'incomplete',candidateCountLowerBound:21,source:'omnilist'}
        for (const item of matches) {
            if (serialComic(item) && query.some(term => sameTitle(item,term)) && (!scope.explicit||sameTitle(item,scope.explicit))) {
                collected.set(item.id,item)
            }
        }
        if (collected.size) {
            const decision = compareCatalog([...collected.values()],terms)
            if (decision.state === 'review' || decision.state === 'single' && !needsAliasCheck(decision.item, terms)) {
                return {...decision,source:'omnilist'}
            }
        }
    }
    const rows=[...collected.values()]
    return {...compareCatalog(rows,terms),source:'omnilist'}
}

function connectorIdentity(item) {
    const hosts=providerHosts[item.provider]
    if (!hosts || !serialComic(item) || !/^[1-9]\d{0,17}$/u.test(item.externalId)) return null
    let reference
    try {
        const url=new URL(item.attribution?.url)
        if (url.protocol!=='https:'||!hosts.includes(url.host)||url.username||url.password||url.search||url.hash) return null
        reference={label:item.provider,url:url.href}
    } catch { return null }
    // Store only attributed connector metadata. Never persist reader or owner fields in a shared page.
    try {
        const creatorCredits = (item.creators ?? []).flatMap(creator => {
            try {
                const name = publicText(creator.name, 120)
                const role = creator.role ? publicText(creator.role, 64) : undefined
                return [{name, ...(role && {role})}]
            } catch { return [] }
        })
        let description
        try { if (item.synopsis) description = publicText(item.synopsis, 4000) } catch { /* Optional source metadata. */ }
        const page=require('./readingPage')
        return {title:publicText(item.title, catalogTitleLimit),kind:item.kind,
            ...(page.supported(item.provider) && item.pageDetail && {providerPage:page.detail(item)}),
            aliases:(item.aliases??[]).flatMap(alias=>{
                try { return [{title:publicText(alias.title??alias, catalogTitleLimit),language:'und'}] } catch { return [] }
            }),externalRefs:[catalogRef({provider:item.provider,domain:item.kind,externalId:item.externalId})],
            publication:{references:[reference], ...(creatorCredits.length || description ? {editionDetails:{
                ...(creatorCredits.length && {creatorCredits, creators:[...new Set(creatorCredits.map(({name}) => name))]}),
                ...(description && {description}),
            }} : {})}}
    } catch { return null }
}

async function fallback(owner,terms) {
    const scope=termsFor(terms)
    for (const term of scope.names) {
        if (term.length > 180) continue
        // This is the entire outbound request. Aliases travel one at a time as public title queries.
        const response=await Connector.lookupReadingProviders({title:term,providers})
        if (unavailable.has(response.state)) return {state:'miss',reason:'provider-unavailable',source:'connector'}
        const candidates=new Map()
        for (const item of response.candidates??[]) {
            if (!serialComic(item,terms.kind)||!sameTitle(item,term)||scope.explicit&&!sameTitle(item,scope.explicit)) continue
            const identity=connectorIdentity(item)
            if (!identity) continue
            const matches=await Catalog.exact(null,{externalRefs:identity.externalRefs},null,true)
            const [existing]=matches
            if (matches.length>1 || existing && !serialComic(existing,terms.kind)) return {state:'review',items:[],source:'connector'}
            const key=existing?String(existing._id):identity.externalRefs[0].key
            if (!candidates.has(key)) candidates.set(key,{...item,identity,existing})
        }
        if (candidates.size) return {...compare([...candidates.values()],terms),source:'connector'}
    }
    return {state:'miss',source:'connector'}
}

const projected = item => ({title:item.title,kind:item.kind,...(item.id&&{id:item.id}),
    ...(item.provider&&{provider:item.provider})})

async function preview(owner,device,terms) {
    let decision=await shared(owner,terms)
    if (decision.state==='miss' && terms.allowProviders && !terms.mixedScope) decision=await fallback(owner,terms)
    if (decision.state!=='single') {
        return {state:decision.state,source:decision.source,reason:decision.reason,choices:(decision.items??[]).map(projected)}
    }
    const now=Date.now()
    for (const [key,value] of tokens) if (value.expires<=now) tokens.delete(key)
    if (tokens.size>=limit) tokens.delete(tokens.keys().next().value)
    const token=randomUUID(), item=decision.item
    tokens.set(token,{owner,device:String(device.id),terms,decision,expires:now+lifetime})
    return {state:'single',source:decision.source,match:projected(item),resolution:token}
}

async function resolveForSave(owner,device,sourceKey,token,session) {
    const reviewed=tokens.get(token)
    if (!reviewed || reviewed.owner!==owner || reviewed.device!==String(device.id) ||
        reviewed.terms.sourceKey!==sourceKey || reviewed.expires<=Date.now()) throw changed()
    return resolveDecision(owner,reviewed.terms,reviewed.decision,session)
}

async function resolveDecision(owner,terms,decision,session,intake) {
    const current=await shared(owner,terms,session)
    if (decision.source==='omnilist') {
        if (current.state!=='single' || current.item.id!==decision.item.id || current.item.revision!==decision.item.revision) throw changed()
        return Catalog.byId(null,current.item.id,session)
    }
    const {identity,existing}=decision.item
    if (current.state!=='miss') {
        const matches=await Catalog.exact(null,{externalRefs:identity.externalRefs},session,true)
        if (current.state!=='single' || matches.length!==1 || String(matches[0]._id)!==current.item.id) throw changed()
        if (existing && String(existing._id)!==current.item.id) throw changed()
        return matches[0]
    }
    if (existing) {
        const media=await Catalog.byId(null,existing._id,session)
        if (!media || String(media._id)!==String(existing._id) || media.identityRevision!==existing.identityRevision) throw changed()
    }
    return Catalog.ensureProviderReading(identity,session,intake)
}

module.exports={request,preview,resolveForSave,shared,termsFor,compare,compareCatalog,needsAliasCheck,connectorIdentity,resolveDecision}
