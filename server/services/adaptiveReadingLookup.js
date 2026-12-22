'use strict'

// Transport-neutral pilot. Callers must inject their adapters; there is no production route or implicit networking.
const providerNames = new Set(['OMNILIST','ANILIST','KITSU','MANGAUPDATES','WEBTOON','TAPAS','VIZ','KAKAO','NAVER','TAPPYTOON'])
const publisherNames = new Set(['WEBTOON','TAPAS','VIZ','KAKAO','NAVER','TAPPYTOON'])
const badText = /[\p{Cc}\p{Cf}<>\\]|\b(?:https?|ftp|file):|www\.|:\/\/|(?:[a-z0-9-]+\.)+[a-z]{2,24}\/|\b(?:token|password|cookie)\s*=/iu
const normalize = value => value.normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu)?.join(' ') ?? ''
const formats = new Set(['MANGA','MANHWA','MANHUA','WEBCOMIC','BOOK','NOVEL','LIGHT_NOVEL','ONE_SHOT','DOUJIN','UNKNOWN'])
const fail = () => { throw Object.assign(new TypeError('Supply only bounded reading IDs, public titles and approved aliases.'),{status:400,code:'invalid_reading_batch'}) }
function clean(value,max=180) {
    if (typeof value !== 'string' || value.length > max || badText.test(value) || !normalize(value)) return null
    return value.trim().replace(/\s+/gu,' ')
}
function shape(value, fields) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key=>!fields.includes(key))) fail()
}
function ref(value,providers) {
    if (!value || !providers.has(value.provider) || typeof value.externalId !== 'string' ||
        !/^[a-z0-9][a-z0-9_-]{0,79}$/i.test(value.externalId)) return null
    return {provider:value.provider,externalId:value.externalId}
}
const idKey = value => value.provider+':'+value.externalId
const take = (value,count) => Array.isArray(value) ? value.slice(0,count) : []

function parse(input,maxItems) {
    shape(input,['items','externalTitlesApproved'])
    if (!Array.isArray(input.items) || !input.items.length || input.items.length > maxItems ||
        input.externalTitlesApproved !== undefined && typeof input.externalTitlesApproved !== 'boolean') fail()
    const seen = new Set()
    return input.items.map(raw => {
        shape(raw,['key','title','aliases','linked','publisherRef','privateSource'])
        if (typeof raw.key !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(raw.key) || seen.has(raw.key) ||
            raw.privateSource !== undefined && typeof raw.privateSource !== 'boolean') fail()
        seen.add(raw.key)
        const title = clean(raw.title)
        if (!title) fail()
        const ids = {}
        for (const [name,providers] of [['linked',providerNames],['publisherRef',publisherNames]]) {
            if (raw[name] === undefined) continue
            shape(raw[name],['provider','externalId'])
            ids[name] = ref(raw[name],providers)
            if (!ids[name]) fail()
        }
        if (raw.aliases !== undefined && (!Array.isArray(raw.aliases) || raw.aliases.length > 8)) fail()
        const nameKeys = new Set([normalize(title)])
        const aliases = (raw.aliases ?? []).map(alias => {
            const name = clean(alias)
            if (!name) fail()
            return name
        }).filter(alias => {
            const key = normalize(alias)
            if (nameKeys.has(key)) return false
            nameKeys.add(key)
            return true
        })
        return {key:raw.key,title,aliases,privateSource:raw.privateSource === true,...ids}
    })
}

function candidate(raw,originatingProviders) {
    const base = ref(raw,originatingProviders)
    const title = clean(raw?.title)
    if (!base || !title) return null
    const format = typeof raw.format === 'string' ? raw.format.toUpperCase().replaceAll(' ','_') : 'UNKNOWN'
    const kind = typeof raw.kind === 'string' ? raw.kind.toUpperCase() : 'UNKNOWN'
    const aliases = take(raw.aliases,24).map(item=>clean(typeof item === 'string' ? item : item?.title)).filter(Boolean)
    const creators = take(raw.creators,16).map(item=>{
        const name = clean(typeof item === 'string' ? item : item?.name)
        if (!name) return null
        const role = clean(item?.role,64)
        return role ? {name,role} : {name}
    }).filter(Boolean)
    const publisherRefs = []
    const keys = new Set()
    for (const item of take(raw.publisherRefs,8)) {
        const identity = ref(item,publisherNames)
        if (!identity || keys.has(idKey(identity))) continue
        keys.add(idKey(identity))
        publisherRefs.push(identity)
    }
    // Titles, creator names and edition fields remain review evidence, never enough for a merge.
    return {...base,title,kind:formats.has(kind) ? kind : 'UNKNOWN',format:formats.has(format) ? format : 'UNKNOWN',
        aliases:[...new Set(aliases)],creators,publisherRefs}
}

function fromAniList(payload) {
    // Same normalized summary shape as utils/anilistProvider searchAniListMedia.
    const rows = Array.isArray(payload) ? payload : payload?.media ?? payload?.items ?? payload?.results ?? []
    return take(rows,8).map(media => ({
        provider:'ANILIST',externalId:String(media.id ?? media.externalId ?? ''),kind:media.kind ?? media.mediaType,format:media.format,
        title:typeof media.title === 'string' ? media.title : media.title?.userPreferred ?? media.title?.english ?? media.title?.romaji ?? media.title?.native,
        aliases:[media.title?.english,media.title?.romaji,media.title?.native,...take(media.synonyms,20),...take(media.aliases,20)],
        creators:media.creators ?? [],publisherRefs:media.publisherRefs ?? [],
    }))
}

const named = (row,c) => [c.title,...c.aliases].some(value =>
    row.names.has(normalize(value)))
const publisherMatches = (row,c) => row.item.publisherRef &&
    c.publisherRefs.some(identity=>idKey(identity) === idKey(row.item.publisherRef))
const stronger = (a,b) => (a === 'publisher_id' || b === 'publisher_id') ? 'publisher_id' : 'name'

function createAdaptiveReadingLookup({lookupAniList,lookupFallback,lookupLocal = async()=>[],maxItems=20,
    maxQueries=18,clock=Date.now,cacheLimit=96,cacheTtl=15*60_000} = {}) {
    if (typeof lookupAniList !== 'function' || typeof lookupFallback !== 'function' || typeof lookupLocal !== 'function' ||
        ![maxItems,maxQueries,cacheLimit,cacheTtl].every(n=>Number.isSafeInteger(n)&&n>0)) throw new TypeError('Explicit pilot adapters and bounds are required.')
    const cache = new Map()
    const normalResults = new Set(['candidates','unmatched'])
    const allowable = {primary:new Set(['ANILIST']), fallback:new Set(['KITSU','MANGAUPDATES'])}

    async function resolveReadingBatch(input) {
        const items = parse(input,maxItems)
        const metrics = {items:items.length,linked:0,localExact:0,privateHeld:0,primaryCalls:0,fallbackCalls:0,
            cacheHits:0,deduplicated:0,aliasProbes:0,limits:0,providerErrors:0}
        const requestMemo = new Map()
        const makeRow = item => ({item, candidates:new Map(),names:new Set([item.title,...item.aliases].map(normalize)),
            primaryAcceptable:false, unavailable:false, limited:false, done:null})

        function add(row,kind,values) {
            for (const raw of take(values,12)) {
                const c = candidate(raw,allowable[kind])
                if (!c) continue
                const exact = publisherMatches(row,c)
                if (!exact && !named(row,c)) continue
                const identity = idKey(c)
                const previous = row.candidates.get(identity)
                if (!previous && row.candidates.size >= 24) break
                row.candidates.set(identity,{...(previous ?? c),evidence:stronger(previous?.evidence,exact?'publisher_id':'name')})
            }
        }

        async function lookup(row, kind, title, isAlias = false) {
            const key = kind+'|'+normalize(title)
            let result
            if (requestMemo.has(key)) {
                result=requestMemo.get(key)
                metrics.deduplicated++
            } else {
                const saved=cache.get(key)
                if (saved && (clock()-saved.time)<cacheTtl) {
                    metrics.cacheHits++
                    result=saved.result
                } else {
                    cache.delete(key)
                    if (metrics.primaryCalls+metrics.fallbackCalls >= maxQueries) {
                        metrics.limits++
                        row.limited=true
                        return
                    }
                    metrics[kind==='primary'?'primaryCalls':'fallbackCalls']++
                    if (isAlias) metrics.aliasProbes++
                    try {
                        const out = await (kind==='primary' ? lookupAniList : lookupFallback)(title)
                        const values = (kind==='primary' ? fromAniList(out) : take(out?.candidates,10))
                            .map(raw=>candidate(raw,allowable[kind])).filter(Boolean)
                        const missing = kind==='fallback' && !normalResults.has(out?.state)
                        result={values,missing}
                        if (!missing) {
                            if (cache.size>=cacheLimit) cache.delete(cache.keys().next().value)
                            cache.set(key,{time:clock(),result})
                        } else metrics.providerErrors++
                    } catch {
                        metrics.providerErrors++
                        result={values:[],missing:true}
                    }
                }
                requestMemo.set(key,result)
            }
            row.unavailable ||= result.missing
            add(row,kind,result.values)
        }

        const rows=items.map(makeRow)
        for (const row of rows) {
            const {item}=row
            if (item.linked) {
                metrics.linked++
                row.done={state:'linked',identity:item.linked}
                continue
            }
            if (item.publisherRef) {
                let local
                try { local=await lookupLocal(item.publisherRef) } catch { metrics.providerErrors++; row.unavailable=true }
                // Only a single non-provisional exact reference from the local catalog can settle identity.
                const exacts=take(local,10).filter(hit=>!hit.provisional&&
                    take(hit.publisherRefs,12).some(value=>value&&idKey(value)===idKey(item.publisherRef)))
                    .map(hit=>candidate(hit,new Set(['OMNILIST']))).filter(Boolean)
                if (new Set(exacts.map(idKey)).size===1) {
                    metrics.localExact++
                    row.done={state:'exact',identity:exacts[0],evidence:'publisher_id'}
                    continue
                }
                if (exacts.length>1) {
                    row.done={state:'ambiguous',reason:'publisher_conflict',candidates:exacts}
                    continue
                }
            }
            if (item.privateSource && input.externalTitlesApproved!==true) {
                metrics.privateHeld++
                row.done={state:'private_pending'}
                continue
            }
            await lookup(row,'primary',item.title)
            row.primaryAcceptable=row.candidates.size===1 && (!item.publisherRef ||
                [...row.candidates.values()].some(candidate=>candidate.evidence==='publisher_id'))
        }
        for (const row of rows) {
            if (row.done || row.primaryAcceptable || row.limited) continue
            await lookup(row,'fallback',row.item.title)
            if (row.limited) continue
            // Only the missing or ambiguous cases pay for aliases. Search two distinct titles at most.
            for (const alias of row.item.aliases.slice(0,2)) {
                if (row.candidates.size===1) break
                await lookup(row,'primary',alias,true)
                if (row.limited||row.candidates.size===1) break
                await lookup(row,'fallback',alias,true)
                if (row.limited) break
            }
        }
        return {items:rows.map(({item,done,candidates,limited,unavailable})=>{
            const list = [...candidates.values()]
            const state=list.length>1?'ambiguous':list.length===1?'candidate':limited?'limit':unavailable?'unavailable':'unmatched'
            return {key:item.key,...(done ?? {state,candidates:list,...(limited&&{partial:true}),...(unavailable&&{providerUnavailable:true})})}
        }),metrics}
    }
    return {resolveReadingBatch}
}

module.exports={createAdaptiveReadingLookup}
