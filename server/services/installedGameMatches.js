// Exact installed-title comparison uses existing public works only. Missing or
// ambiguous data leaves the normal provider search and review paths available.
const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const Item = require('../models/mediaListItem')
const {shape, array, invalid, gameKinds, ApiError} = require('../utils/companionInput')
const {discoveryText, sourceIdentity} = require('../utils/gameInput')
const {rememberGameEvidence,searchVndb,snapshotPatch} = require('./gameCatalog')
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
        kind:{$in:[...gameKinds,null]},workState:{$ne:'details-under-review'},
        $or:[{titleKeys:{$in:titles}},{title:{$in:inputs.map(g=>g.title)}}]})
        .select('title overrides.title developer').collation({locale:'en',strength:2})
        .limit(201).maxTimeMS(2500).session(session).lean()
    const empty = () => ({revision:1,ownerId:String(ownerId),matches:inputs.map(()=>null)})
    if (!pages.length || pages.length>200) return empty()
    const sources = await Source.find({entityId:{$in:pages.map(p=>p._id)},source:{$in:['F95','VNDB']}})
        .select('entityId source externalId url lastSuccessAt metadata.title metadata.developer metadata.threadId metadata.threadUrl')
        .limit(801).maxTimeMS(2500).session(session).lean()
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

// Only enrich a Desktop-created game already verified by VNDB. The client
// supplies an ID, never its metadata. All three independent titles and
// credits must agree and the source must still be unclaimed at commit.
async function addF95Source(owner, previous, ref, preview, session) {
    const review = () => { throw new ApiError(409,'identity_review_required','Review the F95 and VNDB records for this game.') }
    const before = previous.value.media
    const [vndb] = before.externalRefs ?? []
    if (previous.value.visibility !== 'public' || before.kind !== 'GAME' || before.provisional ||
        before.workState !== 'identified' || before.externalRefs?.length !== 1 || vndb.provider !== 'VNDB' ||
        ref.provider !== 'F95' || preview?.resolution !== 'identified' || !preview.result) review()
    const item = await Item.findOne({_id:previous.resourceId,user:owner,catalogEntityId:before.id})
        .select('+companion').session(session).lean()
    const proof = item?.companion?.gameIntake
    if (!proof || await Item.exists({_id:{$ne:item._id},$or:[{catalogEntityId:before.id},{mediaIdentityId:before.id}]}).session(session)) review()
    const filter = {_id:before.id,kind:'GAME',workIntakeKey:proof,provisionalOwner:null,mergedInto:null,
        workState:'identified',identityRevision:before.revision,'vndbLookup.state':'verified'}
    const page = await Entity.findOne(filter).session(session).lean()
    if (!page || page.overrides?.title || key(page.title)!==key(before.title) ||
        key(page.developer)!==key(before.developer) || !key(page.developer)) review()
    const input = {title:page.title,developer:page.developer}
    const {matches:[match]} = await compare(owner,[input],session)
    if (match?.mediaId !== before.id || match.provider !== 'VNDB' || match.externalId !== vndb.externalId) review()
    const identity = sourceIdentity('F95',ref.externalId)
    const source = {...identity,...snapshotPatch(preview.result),entityId:page._id,linkedBy:owner}
    if (!reference(source,input) || await Source.exists({source:'F95',
        $or:[{entityId:page._id},{externalId:identity.externalId}]}).session(session)) review()
    const updated = await Entity.findOneAndUpdate(filter,{$inc:{identityRevision:1}},{new:true,session}).lean()
    if (!updated) review()
    await Source.create([source],{session})
    return {entity:updated,resolution:'identified'}
}

module.exports = {read,addF95Source}
