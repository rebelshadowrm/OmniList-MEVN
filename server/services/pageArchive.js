const {randomUUID} = require('node:crypto')
const {Page} = require('../models/pageArchive')
const {archiveArtwork,retainedArtwork,own,publicImage} = require('./pageArtwork')
const {reserveArtwork} = require('./artworkBudget')
const {budgeted,cooldown} = require('../providers/budget')
const {aniListDetail} = require('../utils/anilistProvider')
const {bookDetail} = require('../utils/openLibraryProvider')
const {movieDetail,tvDetail} = require('../utils/tmdbProvider')
const readingPage = require('./readingPage')

const recent = new Map()
const inFlight = new Map()
const connectors = {ANILIST:(domain,id)=>aniListDetail(domain,id),MAL:require('../utils/malDetail').lookup,OPENLIBRARY:(_,id)=>bookDetail(id),
    TMDB:(domain,id)=>domain==='MOVIE'?movieDetail(id):tvDetail(id)}
const fields = new Set(('id mediaType source entityRef title description format coverImage bannerImage genres tags '+
    'requiresAgeGate averageScore popularity progressTotal progressDisplay progressUnit nextAiringEpisode chapters volumes '+
    'startDate endDate status season favourites meanScore sourceMaterial countryOfOrigin hashtag duration synonyms externalLinks '+
    'studios characters staff releaseDate classification seasons numberOfSeasons numberOfEpisodes mediaFacts airingSchedule runtime '+
    'creators').split(' '))

// Only pass server-normalized connector results. A client's tracking payload
// cannot supply credits, cast, remote links or a replacement shared page.
function normalized(ref,value) {
    if (!value || String(value.id)!==ref.externalId || value.mediaType!==ref.domain || value.source!==ref.provider ||
        value.entityRef && value.entityRef.key!==ref.key || !Object.values(value.title??{}).some(v=>typeof v==='string' && v.trim())) {
        throw Error('Provider returned a different catalog identity')
    }
    const result = Object.fromEntries(Object.entries(value).filter(([key])=>fields.has(key)))
    result.entityRef = ref
    // A just-viewed detail may be committed before the artwork worker runs.
    // Apply its image URL policy to the initial snapshot as well.
    const json = JSON.stringify(result,(key,value)=>{
        if (typeof value==='string' && ['large','medium','extraLarge','bannerImage'].includes(key)) {
            return own.test(value) ? value : publicImage(value) || ''
        }
        return value
    })
    if (json.length>1500000) throw Error('Catalog detail is too large')
    return JSON.parse(json)
}

function hasDescription(value) {
    return typeof value==='string' && !/^(?:unknown|no synopsis available(?: yet)?[.]?|n\/a|---)?$/i.test(
        value.replace(/<[^>]*>/g,'').trim())
}

function keyFor(row,index) {
    if (row==null || typeof row!=='object') return String(row)
    return String(row.node?.id??row.id??row.url??row.name??row.title??index)+'|'+(row.role??'')
}

function mergeGood(previous,latest,field='') {
    if (previous==null || previous==='') return latest
    if (latest==null || typeof latest==='string' && (!latest.trim() || ['---','unknown','Untitled'].includes(latest))) return previous
    if (field==='requiresAgeGate') return previous || latest
    if (field==='description' && !hasDescription(latest)) return previous
    if (['progressTotal','chapters','volumes','numberOfEpisodes','numberOfSeasons'].includes(field) &&
        latest===0 && previous>0) return previous
    if (field==='format' && ['MANGA','ANIME'].includes(latest) && previous) return previous
    if (typeof previous==='string' && own.test(previous) && typeof latest==='string' && !own.test(latest)) return previous
    if (Array.isArray(latest)) {
        if (!latest.length) return previous
        if (!Array.isArray(previous)) return latest
        const older = new Map(previous.map((row,index)=>[keyFor(row,index),row]))
        const merged = latest.map((row,index)=>{
            const key = keyFor(row,index)
            const saved = older.get(key)
            older.delete(key)
            return mergeGood(saved,row)
        })
        return [...merged,...older.values()]
    }
    if (typeof latest==='object' && typeof previous==='object') {
        if (field==='rating' && latest.average==null && previous.average!=null) return previous
        const result = {...previous}
        for (const [key,value] of Object.entries(latest)) {
            if (key!=='__proto__' && key!=='constructor' && key!=='prototype') result[key]=mergeGood(previous[key],value,key)
        }
        // A partial AniList response falls back to romaji for display. It
        // shouldn't erase a previously returned English title or its spelling.
        if (field==='title' && !latest.english && previous.english && latest.userPreferred===latest.romaji) {
            result.userPreferred=previous.english
        }
        return result
    }
    return latest
}

async function lookup(ref,{forArchive=false}={}) {
    const get = connectors[ref.provider]
    if (!get && !readingPage.supported(ref.provider)) throw Error('Unsupported provider')
    const detail = normalized(ref,get ? await get(ref.domain,ref.externalId) : await readingPage.load(ref))
    recent.delete(ref.key)
    recent.set(ref.key,{detail:structuredClone(detail),expires:Date.now()+600000})
    if (recent.size>80) recent.delete(recent.keys().next().value)
    if (!forArchive && !detail.title.english && detail.title.romaji) detail.title.english=detail.title.romaji
    return detail
}

function project(base,page) {
    if (!page?.detail || String(page.mediaId)!==base.workId) return base
    const result = mergeGood(base,page.detail)
    result.workId = base.workId
    result.workState = base.workState
    result.entityRef = base.entityRef
    const next = page.detail.title
    if (!next?.english && next?.romaji) {
        result.title.english=next.romaji
        result.title.userPreferred=next.userPreferred || next.romaji
    }
    if (page.savedAt) result.archive = {provider:base.entityRef.provider,externalId:base.entityRef.externalId,
        savedAt:page.savedAt,revision:page.revision,artworkPending:page.artwork?.filter(a=>!a.path).length??0}
    return result
}

async function queueWork(work,session) {
    if (work.provisional) return
    for (const reference of work.externalRefs) {
        if (reference.provider==='MAL' && work.externalRefs.some(row=>row.provider==='ANILIST')) continue
        const ref = require('../utils/entityRef').catalogRef(reference)
        await queue(ref,work.id,session)
    }
}

async function queue(ref,mediaId,session) {
    if (!connectors[ref.provider] && !readingPage.supported(ref.provider)) return
    const warmed = recent.get(ref.key)
    // Commit the trusted preview in the same transaction as the binding.
    // A crash after the receipt can now resume without another provider call.
    const previous = await Page.findOneAndUpdate({_id:ref.key},{$setOnInsert:{mediaId,domain:ref.domain,reference:ref,
        ...(warmed?.expires>Date.now() && {detail:warmed.detail}),
        attempts:0,nextAttempt:new Date(),revision:0}},{upsert:true,session,new:false})
        .select('mediaId savedAt nextAttempt attempts revision detail.coverImage detail.description detail.startDate detail.status')
        .lean()
    // A saved search result is not necessarily a complete page. Revisit old
    // gaps on a real save, at most once a week, without disturbing backoff.
    if (!previous?.savedAt || previous.nextAttempt || previous.attempts>=6 ||
        String(previous.mediaId)!==String(mediaId) || Date.now()-previous.savedAt<7*86400000) return
    const detail=previous.detail
    const cover=Object.values(detail?.coverImage??{}).some(value=>own.test(value)||publicImage(value))
    if (cover && hasDescription(detail.description) && (ref.provider!=='ANILIST' || detail.startDate && detail.status)) return
    await Page.updateOne({_id:ref.key,mediaId,revision:previous.revision,nextAttempt:null,leaseUntil:null},
        {$set:{enrich:true,nextAttempt:new Date()}},{session})
}

async function persist(ref,mediaId,{detail,refresh=false,artOnly=false,base}={}) {
    const before = await Page.findById(ref.key).lean()
    if (before && String(before.mediaId)!==String(mediaId)) throw Error('Catalog association changed')
    if (!refresh && !artOnly && before?.savedAt && !before.enrich) return before
    if (!refresh && !before?.savedAt && !before?.enrich) detail ??= before?.detail
    const provider = 'PAGE:'+ref.provider
    if (!detail && !artOnly) {
        try { detail = await budgeted(provider,()=>lookup(ref,{forArchive:true})) }
        catch (error) {
            if (error.status===429 && error.code!=='rate_limited') await cooldown(provider,60)
            throw error
        }
    }
    const next = structuredClone(artOnly?before.detail:normalized(ref,detail))
    if (!next.coverImage?.large && !before?.detail?.coverImage?.large && base?.coverImage?.large) {
        next.coverImage=structuredClone(base.coverImage)
    }
    const latest = await archiveArtwork(next,before?.artwork,refresh)
    const merged = mergeGood(before?.detail,next)
    const artwork = retainedArtwork(merged,before?.artwork,latest)
    const retry = artwork.some(image=>!image.path)
    // Capacity deferrals must never exhaust the connector retry allowance.
    const deferred = retry && !await reserveArtwork()
    const attempts = retry && !deferred ? (before?.attempts??0)+1 : 0
    const patch = {mediaId,domain:ref.domain,reference:ref,detail:merged,artwork,attempts,
        enrich:false,savedAt:artOnly?before.savedAt:new Date(),nextAttempt:deferred ? new Date(Date.now()+3600000) :
            retry && attempts<6?new Date(Date.now()+60000*attempts):null}
    // An intervening refresh wins. Never replace newer fields with a stale result.
    const result = await Page.findOneAndUpdate({_id:ref.key,revision:before?.revision??0},
        {$set:patch,$inc:{revision:1},$unset:{leaseUntil:1,lease:1}},
        {upsert:!before,new:true,setDefaultsOnInsert:false}).lean()
    return result??Page.findById(ref.key).lean()
}
function repair(ref,mediaId,options={}) {
    if (inFlight.has(ref.key)) return inFlight.get(ref.key)
    const operation = persist(ref,mediaId,options).finally(()=>inFlight.delete(ref.key))
    inFlight.set(ref.key,operation)
    return operation
}

async function onSave(ref,mediaId,base) {
    if (!connectors[ref.provider]) return
    const warmed = recent.get(ref.key)
    if (warmed?.expires>Date.now()) await repair(ref,mediaId,{detail:warmed.detail,base})
}

async function repairNext() {
    const now = new Date(), lease=randomUUID()
    const job = await Page.findOneAndUpdate({nextAttempt:{$type:'date',$lte:now},
        $or:[{leaseUntil:null},{leaseUntil:{$lt:now}}]},
    {$set:{leaseUntil:new Date(+now+120000),lease}},{sort:{nextAttempt:1},new:true}).lean()
    if (!job) return false
    try {
        const Catalog = require('./companionCatalog')
        const exact = await Catalog.exact(null,{externalRefs:[job.reference]},null,true)
        if (exact.length!==1 || String(exact[0]._id)!==String(job.mediaId) || exact[0].provisionalOwner) {
            await Page.updateOne({_id:job._id,lease},{$set:{nextAttempt:null},$unset:{lease:1,leaseUntil:1}})
            return true
        }
        // MangaUpdates replaces its cover URL when the art changes. Spend
        // one retry on the exact record instead of retrying a dead URL forever.
        const renewCover = job.reference.provider==='MANGAUPDATES' && job.attempts===3 &&
            job.artwork?.some(image=>!image.path && image.source===job.detail?.coverImage?.large)
        const refresh = Boolean(job.enrich || renewCover)
        await repair(job.reference,job.mediaId,{refresh,artOnly:!refresh&&Boolean(job.savedAt),base:exact[0].snapshot})
    } catch (error) {
        // A failed detail lookup must not strand artwork already in the snapshot.
        if (job.enrich && job.detail && job.attempts>=2) {
            await Page.updateOne({_id:job._id,lease},{$set:{enrich:false,attempts:0,nextAttempt:new Date()},
                $unset:{lease:1,leaseUntil:1}})
            return true
        }
        const attempts = job.attempts+(error.code==='rate_limited'?0:1)
        const delay = Math.max(error.retryAfter??0,Math.min(3600,15*2**attempts))
        await Page.updateOne({_id:job._id,lease},{$set:{attempts,nextAttempt:attempts<6?new Date(Date.now()+delay*1000):null},
            $unset:{lease:1,leaseUntil:1}})
    }
    return true
}

// Only newly added or specifically requested IDs enter this queue. Opening a
// library must never trigger a full backfill or a live provider crawl.
function startRepair() {
    let active
    const timer=setInterval(()=>{
        if (!active) active=repairNext().catch(()=>false).finally(()=>{active=null})
    },10000)
    timer.unref()
    return ()=>{clearInterval(timer);return active}
}
module.exports={lookup,project,queue,queueWork,repair,onSave,repairNext,startRepair,mergeGood}
