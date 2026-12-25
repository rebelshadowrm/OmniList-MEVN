// Only Desktop pages explicitly queued at publication are eligible. The
// existing game worker runs these after normal refresh jobs. Never enumerate
// account lists, personal interests, file paths or private identities here.
const {Entity, Source, enabledGameProviders, searchVndb, cachedVndb, snapshotPatch, refreshGamePage} = require('./gameCatalog')
const {gamePagePatch,syntheticGameTitle} = require('./gamePageDetails')
const {discoveryText,sourceIdOnly} = require('../utils/gameInput')
const {canonicalEntityRef} = require('../utils/entityRef')
const {gameArtwork} = require('./pageArtwork')
const {providerWaits} = require('../providers/budget')
const Item = require('../models/mediaListItem')
const {Receipt,Reference,GameSourceClaim} = require('../models/companion')

const normalize = text => typeof text === 'string' ? text.normalize('NFKC').trim().replace(/\s+/g,' ').toLowerCase() : ''
const eligible = {kind:'GAME',provisionalOwner:null,mergedInto:null,workState:'details-under-review',
    'vndbLookup.state':{$in:['queued','waiting']}}
function queueVndb(title) {
    if (!enabledGameProviders().has('VNDB') || !title || /^unidentified game\b/i.test(title)) return
    try { discoveryText(title,'title',200) } catch { return }
    return {state:'queued',nextAt:new Date(),attempts:0}
}

function uniqueIdentity(row,results) {
    const identity=sourceIdOnly('VNDB',row.externalId)
    return row.externalId===identity.externalId && (row.source==null || row.source===identity.source) &&
        (row.url==null || row.url===identity.url) &&
        results.filter(r=>sourceIdOnly('VNDB',r.externalId).externalId===identity.externalId).length===1
}

function evaluate(game, {results,more}) {
    const name = normalize(game.title), credit = normalize(game.developer)
    const exact = results.filter(({metadata}) => [metadata.title,...(metadata.aliases ?? [])]
        .some(title => normalize(title) === name))
    // A unique, complete result with an exact package title AND developer
    // can supply the page. Partial searches and title-only hits need review.
    const [first] = exact
    const developer=credit.replace(/[^\p{L}\p{N}]/gu,'')
    const confirmed = more === false && exact.length === 1 &&
        name.replace(/[^\p{L}\p{N}]/gu,'').length>=3 && !/^(?:f95 \d+|vndb v\d+|unidentified game\b.*)$/.test(name) &&
        developer.length>=2 && !/^(unknown|none|anonymous|uncredited|developer|studio|default|na|renpy|unity|defaultcompany)$/.test(developer) &&
        normalize(first.metadata.developer) === credit && normalize(first.metadata.title) === name && uniqueIdentity(first,results)
    const candidates = [...new Map([...exact,...results].map(row=>[row.externalId,row])).values()]
        .slice(0,5).map(({externalId,metadata})=>({
            externalId:sourceIdOnly('VNDB',externalId).externalId,title:metadata.title,
            ...(metadata.developer && {developer:metadata.developer.slice(0,160)}),
        }))
    return {candidates,verified:confirmed ? first : null}
}

async function initialLookup(game,session) {
    const queued=queueVndb(game.title)
    if (!queued) return
    const cached=await cachedVndb(game.title,1,session)
    if (!cached) return queued
    const {verified,candidates}=evaluate(game,cached)
    if (verified) return queued
    return {state:candidates.length ? 'review' : cached.more===false ? 'no-match' : 'incomplete',candidates}
}

// The queue is a work hint. Only the original Desktop publisher can authorize
// an automatic source on a still-unedited, unshared page. Recheck everything
// inside the commit because the search and any artwork fetch may take time.
async function publisher(game,session=null) {
    if (!/^[a-f0-9]{64}$/.test(game.workIntakeKey ?? '') ||
        ![1,2].includes(game.identityRevision) || game.snapshot || game.metadataSnapshot?.attribution || game.metadataSnapshot?.revision ||
        game.overrides?.description || game.overrides?.title && game.overrides.title!==game.title) return
    const readers = await Item.find({$or:[{catalogEntityId:game._id},{mediaIdentityId:game._id}]})
        .select('user mediaType catalogEntityId +mediaIdentityId +companionPrivate companion.gameIntake')
        .limit(2).session(session).lean()
    const [item] = readers
    const mediaId=String(game._id)
    if (readers.length!==1 || !item.user || item.mediaType!=='GAME' || item.companionPrivate ||
        String(item.catalogEntityId)!==mediaId || String(item.mediaIdentityId)!==mediaId ||
        item.companion?.gameIntake!==game.workIntakeKey) return
    const owner=item.user, trackingId=String(item._id)
    const published = (revision,visibility) => Receipt.exists({owner,'response.results':{$elemMatch:{
        'outcome.saved.trackingId':trackingId,'outcome.saved.mediaId':mediaId,
        'outcome.saved.mediaRevision':revision,'outcome.saved.workState':'details-under-review',
        'outcome.saved.tracking.visibility':visibility,
    }}}).session(session)
    if (!await published(game.identityRevision,'public')) return
    // Revision 2 is also used for an editor's first change. Allow only a
    // demonstrable legacy private-to-public publication on the same record.
    if (game.identityRevision===2 && (game.overrides?.title!==game.title || !await published(1,'private'))) return
    if (await Receipt.exists({owner,gameEnrichments:{$elemMatch:{mediaId,provider:'VNDB',undone:true}}}).session(session)) return
    if (await Reference.exists({mediaId:game._id}).session(session) ||
        await GameSourceClaim.exists({owner,trackingId:item._id,provider:{$in:['F95','VNDB']}}).session(session)) return
    return {owner,trackingId}
}

async function runPageLookup(search = searchVndb) {
    if (!enabledGameProviders().has('VNDB')) return false
    const wait = (await providerWaits(['VNDB'])).get('VNDB')
    if (+wait > Date.now()) return false
    const lease = new Date(Date.now()+90_000)
    const game = await Entity.findOneAndUpdate({...eligible,'vndbLookup.nextAt':{$lte:new Date()}},
        {$set:{'vndbLookup.nextAt':lease},$inc:{'vndbLookup.attempts':1}},
        {new:true,sort:{'vndbLookup.nextAt':1},timestamps:false}).select('+vndbLookup +workIntakeKey').lean()
    if (!game) return false
    const active = {...eligible,_id:game._id,title:game.title,identityRevision:game.identityRevision,'vndbLookup.nextAt':lease}
    const finish = result => Entity.updateOne(active,{$set:{vndbLookup:result}},{timestamps:false})
    try {
        const author = await publisher(game)
        if (!author) {
            await finish({state:'review'})
            return true
        }
        if (!queueVndb(game.title) || await Source.exists({entityId:game._id})) {
            const skipped = await finish({state:'skipped'})
            if (skipped.modifiedCount) await refreshGamePage(game._id)
            return true
        }
        const response = await search(game.title,1)
        const {candidates,verified} = evaluate(game,response)
        if (!verified) {
            await finish({state:candidates.length ? 'review' : response.more === false ? 'no-match' : 'incomplete',candidates})
            return true
        }
        const identity = sourceIdOnly('VNDB',verified.externalId)
        const snapshot = snapshotPatch(await gameArtwork(verified),undefined,identity)
        const source = {...identity,entityId:game._id,...snapshot}
        await Entity.db.transaction(async session => {
            // A source on another work requires a reviewed merge. A concurrent
            // admin edit or redirect wins over this background result.
            const current = await Entity.findOne(active).select('+workIntakeKey').session(session).lean()
            if (!current) return
            const live = await publisher(current,session)
            const externalId = identity.externalId
            const ref = {domain:'GAME',provider:'VNDB',externalId}
            const duplicate = {$or:[ref,{key:canonicalEntityRef(ref).key}]}
            if (!live || !author.owner.equals(live.owner) || author.trackingId!==live.trackingId ||
                current.developer!==game.developer || current.workIntakeKey!==game.workIntakeKey ||
                await Source.exists({$or:[{source:'VNDB',externalId},{entityId:game._id}]}).session(session) ||
                await Reference.exists(duplicate).session(session) ||
                await GameSourceClaim.exists({owner:author.owner,...duplicate}).session(session)) {
                await Entity.updateOne(active,{$set:{vndbLookup:{state:'review',candidates}}},{session,timestamps:false})
                return
            }
            const patch = gamePagePatch(current,[source],{addVn:true})
            const update = {...patch,$set:{...patch.$set,vndbLookup:{state:'verified'}},$inc:{identityRevision:1}}
            if (syntheticGameTitle(current)) update.$unset={'overrides.title':1}
            const result = await Entity.updateOne(active,update,{session})
            if (result.modifiedCount) await Source.create([source],{session})
        })
    } catch(error) {
        const attempts = game.vndbLookup.attempts
        const seconds = Math.max(error.retryAfter || 0,Math.min(3600,60*attempts))
        await finish(attempts >= 4 && error.code !== 'rate_limited' ? {state:'incomplete'} :
            {state:'waiting',attempts,nextAt:new Date(Date.now()+seconds*1000)})
    }
    return true
}
module.exports={queueVndb,initialLookup,runPageLookup,evaluate}
