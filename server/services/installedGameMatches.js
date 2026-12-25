// Exact installed-title comparison uses existing public works only. Missing or
// ambiguous data leaves the normal provider search and review paths available.
const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const {shape, array, invalid, gameKinds} = require('../utils/companionInput')
const {discoveryText, sourceIdentity} = require('../utils/gameInput')
const {rememberGameEvidence,searchVndb} = require('./gameCatalog')
const {queueVndb,evaluate} = require('./gamePageLookup')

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

function reference(source, wanted) {
    const {metadata, source:provider, externalId, url} = source
    if (!source.lastSuccessAt || key(metadata?.title) !== key(wanted.title) ||
        key(metadata?.developer) !== key(wanted.developer)) return null
    try {
        const id = sourceIdentity(provider,externalId)
        if (id.url !== url || id.externalId !== externalId) return null
        if (provider === 'F95' && (metadata.threadId !== externalId || metadata.threadUrl !== url)) return null
        return {provider,externalId}
    } catch { return null }
}

async function compare(ownerId, inputs, session=null) {
    const titles = [...new Set(inputs.map(g => key(g.title)))]
    // Some older provider-created entities have no titleKeys.
    const pages = await Entity.find({mergedInto:null, provisionalOwner:null,
        kind:{$in:[...gameKinds,null]},
        $or:[{titleKeys:{$in:titles}},{title:{$in:inputs.map(g=>g.title)}}]})
        .select('title overrides.title developer workState').collation({locale:'en',strength:2})
        .limit(201).maxTimeMS(2500).session(session).lean()
    const empty = () => ({revision:1,ownerId:String(ownerId),matches:inputs.map(()=>null)})
    if (!pages.length || pages.length>200) return empty()
    const sources = await Source.find({entityId:{$in:pages.map(p=>p._id)},source:{$in:['F95','VNDB']}})
        .select('entityId source externalId url lastSuccessAt metadata.title metadata.developer metadata.threadId metadata.threadUrl')
        .limit(801).maxTimeMS(2500).session(session).lean()
    if (sources.length>800) return empty()
    // An incomplete page with a verified provider is still a candidate.
    // Unidentified title-only intake rows cannot veto a verified work.
    const sourced = new Set(sources.map(s=>String(s.entityId)))
    const matches = inputs.map(input => {
        if (generic.test(key(input.developer)) || key(input.developer).length<2 || key(input.title).length<3) return null
        const candidates = pages.filter(p => key(p.overrides?.title || p.title) === key(input.title) &&
            (p.workState !== 'details-under-review' || sourced.has(String(p._id))))
        if (candidates.length!==1) return null
        const [page] = candidates
        if (page.developer && key(page.developer)!==key(input.developer)) return null
        const records = sources.filter(s=>String(s.entityId)===String(page._id))
        if (new Set(records.map(r=>r.source)).size!==records.length) return null
        const refs = records.map(s=>reference(s,input)).filter(Boolean)
        const ref = refs.find(r=>r.provider==='F95') ?? refs.find(r=>r.provider==='VNDB')
        return ref ? {mediaId:String(page._id),...ref,title:input.title,developer:input.developer} : null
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
