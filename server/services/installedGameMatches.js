// Exact installed-title comparison uses existing public works only. Missing or
// ambiguous data leaves the normal provider search and review paths available.
const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const {shape, array, invalid, gameKinds} = require('../utils/companionInput')
const {discoveryText, sourceIdentity} = require('../utils/gameInput')

const key = value => typeof value === 'string' ? value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ') : ''
const generic = /^(?:unknown|unnamed|anonymous|default|default company|defaultcompany|developer|studio|none|n\/a|ren'?py|rpg maker|unity)$/i

function request(raw) {
    const fields = shape(raw, ['title','developer'], 'installed game')
    try {
        return {title:discoveryText(fields.title,'title',200),developer:discoveryText(fields.developer,'developer',160)}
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

async function read(ownerId, body) {
    const {games} = shape(body,['games'],'installed games')
    const inputs = array(games,25,request,'installed games')
    if (!inputs.length) invalid('installed games')
    const titles = [...new Set(inputs.map(g => key(g.title)))]
    // Some older provider-created entities have no titleKeys.
    const pages = await Entity.find({mergedInto:null, provisionalOwner:null,
        kind:{$in:[...gameKinds,null]},workState:{$ne:'details-under-review'},
        $or:[{titleKeys:{$in:titles}},{title:{$in:inputs.map(g=>g.title)}}]})
        .select('title overrides.title developer').collation({locale:'en',strength:2})
        .limit(201).maxTimeMS(2500).lean()
    const empty = () => ({revision:1,ownerId:String(ownerId),matches:inputs.map(()=>null)})
    if (!pages.length || pages.length>200) return empty()
    const sources = await Source.find({entityId:{$in:pages.map(p=>p._id)},source:{$in:['F95','VNDB']}})
        .select('entityId source externalId url lastSuccessAt metadata.title metadata.developer metadata.threadId metadata.threadUrl')
        .limit(801).maxTimeMS(2500).lean()
    if (sources.length>800) return empty()
    const matches = inputs.map(input => {
        if (generic.test(key(input.developer)) || key(input.developer).length<2 || key(input.title).length<3) return null
        const candidates = pages.filter(p => key(p.overrides?.title || p.title) === key(input.title))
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

module.exports = {read}
