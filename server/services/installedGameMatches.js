// Exact installed-title comparison uses existing public works only. Missing or
// ambiguous data leaves the normal provider search and review paths available.
const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const {shape, array, invalid, gameKinds} = require('../utils/companionInput')
const {discoveryText} = require('../utils/gameInput')
const {rememberGameEvidence,searchVndb} = require('./gameCatalog')
const {queueVndb,evaluate} = require('./gamePageLookup')
const {credits:installationCredits} = require('./installationEvidence')
const {verifiedGameSource} = require('./gamePageDetails')

const key = value => typeof value === 'string' ? value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ') : ''
const generic = /^(?:unknown|unnamed|anonymous|default|default company|defaultcompany|developer|studio|none|n\/a|ren'?py|rpg maker|unity)$/i

function request(raw, optionalCredit=false) {
    const fields = shape(raw, ['title','developer'], 'installed game')
    try {
        return {title:discoveryText(fields.title,'title',200),
            developer:optionalCredit && fields.developer===undefined ? '' : discoveryText(fields.developer,'developer',160)}
    } catch {
        invalid('declared title and developer')
    }
}

function sourceNames(source) {
    const {metadata,previousTitles} = source
    return [metadata?.title,...(Array.isArray(previousTitles) ? previousTitles : []),
        ...(Array.isArray(metadata?.aliases) ? metadata.aliases.map(a=>a?.title ?? a) : [])].map(key)
}

function reference(source, wanted) {
    const {metadata, source:provider, externalId} = source
    if (!verifiedGameSource(source) || !sourceNames(source).includes(key(wanted.title)) ||
        key(metadata?.developer) !== key(wanted.developer)) return null
    return {provider,externalId}
}

async function compare(ownerId, inputs, session=null) {
    const titles = [...new Set(inputs.map(g => key(g.title)))]
    // A rename can arrive before the game page and its search keys refresh.
    // Include those source histories and older pages without indexed aliases.
    const names = inputs.map(g=>g.title)
    const prior = await Source.find({source:{$in:['F95','VNDB']},lastSuccessAt:{$ne:null},
        $or:[{previousTitles:{$in:names}},{'metadata.aliases':{$in:names}},{'metadata.aliases.title':{$in:names}}]})
        .select('entityId').collation({locale:'en',strength:2}).limit(201).maxTimeMS(2500).session(session).lean()
    const empty = () => ({revision:1,ownerId:String(ownerId),matches:inputs.map(()=>null)})
    if (prior.length>200) return empty()
    const pages = await Entity.find({mergedInto:null, provisionalOwner:null,
        kind:{$in:[...gameKinds,null]},
        $or:[{titleKeys:{$in:titles}},{title:{$in:names}},{'aliases.title':{$in:names}},{'installEvidence.title':{$in:names}},
            {_id:{$in:prior.map(s=>s.entityId)}}]})
        .select('title overrides.title aliases developer workState +installEvidence').collation({locale:'en',strength:2})
        .limit(201).maxTimeMS(2500).session(session).lean()
    if (!pages.length || pages.length>200) return empty()
    const sources = await Source.find({entityId:{$in:pages.map(p=>p._id)},source:{$in:['F95','VNDB']}})
        .select('entityId source externalId url lastSuccessAt previousTitles metadata.aliases metadata.title metadata.developer metadata.threadId metadata.threadUrl metadata.historical')
        .limit(801).maxTimeMS(2500).session(session).lean()
    if (sources.length>800) return empty()
    // An incomplete page with a verified provider is still a candidate.
    // Unidentified title-only intake rows cannot veto a verified work.
    const byPage = new Map()
    for (const source of sources) {
        const id = String(source.entityId)
        if (!byPage.has(id)) byPage.set(id,[])
        byPage.get(id).push(source)
    }
    const learned=new Map(pages.map(page=>{
        const records=byPage.get(String(page._id)) ?? []
        const source=records.find(r=>r.source==='F95')
        return [String(page._id),installationCredits(page,records,ownerId).map(e=>({
            title:key(e.title || source.metadata.title),developer:key(e.developer || source.metadata.developer),
            ref:{provider:'F95',externalId:e.thread}
        }))]
    }))
    const matches = inputs.map(input => {
        if (generic.test(key(input.developer)) || key(input.developer).length<2 || key(input.title).length<3) return null
        const name = key(input.title)
        const pair=p=>!p.overrides?.title && learned.get(String(p._id)).find(e=>e.title===name && e.developer===key(input.developer))
        const candidates = pages.filter(p => {
            if (pair(p)) return true
            const records = byPage.get(String(p._id)) ?? []
            if (p.workState === 'details-under-review' && !records.length) return false
            const namesMatch = p.overrides?.title ? key(p.overrides.title) === name :
                key(p.title) === name || p.aliases?.some(a=>key(a.title)===name) ||
                    records.some(s=>verifiedGameSource(s) && sourceNames(s).includes(name))
            if (!namesMatch) return false
            // Only exclude a namesake when every verified credit rules it out.
            // Uncredited or contradictory records still require a choice.
            const credits = records.filter(verifiedGameSource).map(s=>key(s.metadata.developer))
            if (p.developer) credits.push(key(p.developer))
            return !records.some(verifiedGameSource) ||
                credits.some(v=>v.length<2 || generic.test(v) || v===key(input.developer))
        })
        if (candidates.length!==1) return null
        const [page] = candidates
        if (!pair(page) && page.developer && key(page.developer)!==key(input.developer)) return null
        const records = byPage.get(String(page._id)) ?? []
        if (new Set(records.map(r=>r.source)).size!==records.length) return null
        const refs = records.map(s=>reference(s,input)).filter(Boolean)
        const ref = pair(page)?.ref ?? refs.find(r=>r.provider==='F95') ?? refs.find(r=>r.provider==='VNDB')
        return ref ? {mediaId:String(page._id),...ref,title:input.title,developer:input.developer,
            ...(pair(page) && {basis:'approved_package'})} : null
    })
    return {revision:1,ownerId:String(ownerId),matches}
}

// Called only for new games after local F95 discovery could not establish a
// match. Existing installations and ordinary comparisons spend no provider slots.
async function read(ownerId,body) {
    const {games,afterSearch}=shape(body,['games','afterSearch'],'installed games')
    if (afterSearch!==undefined && afterSearch!==true) invalid('installed game lookup')
    const inputs=array(games,25,value=>request(value,afterSearch===true),'installed games')
    if (!inputs.length) invalid('installed games')
    const result=await compare(ownerId,inputs)
    if (!afterSearch) return result
    const lookups=[]
    let retryAt=0
    for (const [index,game] of inputs.entries()) {
        if (result.matches[index]) {lookups.push({state:'catalog'});continue}
        if (!queueVndb(game.title)) {lookups.push({state:'skipped'});continue}
        if (!retryAt) {
            try {
                const response=await searchVndb(game.title,1)
                const {verified,candidates}=evaluate(game,response)
                if (verified) {
                    await rememberGameEvidence('VNDB',[verified])
                    lookups.push({state:'verified',provider:'VNDB',externalId:verified.externalId})
                } else if (!candidates.length && response.more!==false) {
                    lookups.push({state:'waiting',retryAt:Math.ceil(Date.now()/1000)+900})
                } else {
                    lookups.push({state:candidates.length ? 'review' : 'no-match'})
                }
                continue
            } catch (error) {
                // An outage is never evidence of a missing title. Let Desktop
                // release its account lock and retry after the connector cooldown.
                retryAt=Math.ceil(Date.now()/1000)+Math.max(1,error.retryAfter||60)
            }
        }
        lookups.push({state:'waiting',retryAt})
    }
    return {...result,lookups}
}

// Check all three identities before supplementing a VNDB page. A verified
// title without a description still has an identity.
async function canSupplement(owner, page, source, existing, session) {
    if (existing.length !== 1 || existing[0].source !== 'VNDB' || source.source !== 'F95' ||
        page.vndbLookup?.state !== 'verified' || !key(page.developer) || page.overrides?.title) return false
    const input = {title:page.title,developer:page.developer}
    if (!reference(existing[0],input) || !reference(source,input)) return false
    const {matches:[match]} = await compare(owner,[input],session)
    return match?.mediaId === String(page._id) && match.provider === 'VNDB' && match.externalId === existing[0].externalId
}

module.exports = {read,canSupplement}
