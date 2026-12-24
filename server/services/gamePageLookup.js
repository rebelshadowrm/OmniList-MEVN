// Only Desktop pages explicitly queued at publication are eligible. The
// existing game worker runs these after normal refresh jobs. Never enumerate
// account lists, personal interests, file paths or private identities here.
const {Entity, Source, enabledGameProviders, searchVndb, cachedVndb, snapshotPatch} = require('./gameCatalog')
const {discoveryText,sourceIdOnly} = require('../utils/gameInput')
const {gameArtwork} = require('./pageArtwork')
const {providerWaits} = require('../providers/budget')

const normalize = text => typeof text === 'string' ? text.normalize('NFKC').trim().replace(/\s+/g,' ').toLowerCase() : ''
const eligible = {kind:'GAME',provisionalOwner:null,mergedInto:null,workState:'details-under-review'}
function queueVndb(title) {
    if (!enabledGameProviders().has('VNDB') || !title || /^unidentified game\b/i.test(title)) return
    try { discoveryText(title,'title',200) } catch { return }
    return {state:'queued',nextAt:new Date(),attempts:0}
}

function evaluate(game, {results,more}) {
    const name = normalize(game.title), credit = normalize(game.developer)
    const exact = results.filter(({metadata}) => [metadata.title,...(metadata.aliases ?? [])]
        .some(title => normalize(title) === name))
    // A unique, complete result with an exact package title AND developer
    // can supply the page. Partial searches and title-only hits need review.
    const [first] = exact
    const confirmed = more === false && exact.length === 1 && credit.length >= 2 &&
        !/^(unknown|none|anonymous|developer|studio|default|n\/a|ren'py|renpy|unity|defaultcompany)$/.test(credit) &&
        normalize(first.metadata.developer) === credit && normalize(first.metadata.title) === name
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

async function runPageLookup(search = searchVndb) {
    if (!enabledGameProviders().has('VNDB')) return false
    const wait = (await providerWaits(['VNDB'])).get('VNDB')
    if (+wait > Date.now()) return false
    const lease = new Date(Date.now()+90_000)
    const game = await Entity.findOneAndUpdate({...eligible,'vndbLookup.nextAt':{$lte:new Date()}},
        {$set:{'vndbLookup.nextAt':lease},$inc:{'vndbLookup.attempts':1}},
        {new:true,sort:{'vndbLookup.nextAt':1},timestamps:false}).select('+vndbLookup').lean()
    if (!game) return false
    const active = {...eligible,_id:game._id,title:game.title,identityRevision:game.identityRevision,'vndbLookup.nextAt':lease}
    const finish = result => Entity.updateOne(active,{$set:{vndbLookup:result}},{timestamps:false})
    try {
        if (!queueVndb(game.title) || await Source.exists({entityId:game._id})) {
            await finish({state:'skipped'})
            return true
        }
        const response = await search(game.title,1)
        const {candidates,verified} = evaluate(game,response)
        if (!verified) {
            await finish({state:candidates.length ? 'review' : response.more === false ? 'no-match' : 'incomplete',candidates})
            return true
        }
        const identity = sourceIdOnly('VNDB',verified.externalId)
        const snapshot = snapshotPatch(await gameArtwork(verified))
        await Entity.db.transaction(async session => {
            // A source on another work requires a reviewed merge. A concurrent
            // admin edit or redirect wins over this background result.
            const existing = await Source.exists({$or:[{source:'VNDB',externalId:identity.externalId},{entityId:game._id}]}).session(session)
            if (existing) {
                await Entity.updateOne(active,{$set:{vndbLookup:{state:'review',candidates}}},{session,timestamps:false})
                return
            }
            const update = {$set:{workState:'identified',vndbLookup:{state:'verified'}},
                $inc:{identityRevision:1},$addToSet:{classifications:'VN'}}
            if (game.overrides?.title===game.title) update.$unset={'overrides.title':1}
            const result = await Entity.updateOne(active,update,{session})
            if (result.modifiedCount) await Source.create([{...identity,entityId:game._id,...snapshot}],{session})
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
