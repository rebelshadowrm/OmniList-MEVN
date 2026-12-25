const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const Item = require('../models/mediaListItem')
const Suggestion = require('../models/gameSourceSuggestion')
const User = require('../models/user/user')
const Review = require('../models/review')
const Discussion = require('../models/discussion')
const {Reference} = require('../models/companion')
const {ApiError} = require('../utils/companionInput')
const {gameRef} = require('../utils/gameInput')
const {gamePageDetails,syntheticGameTitle} = require('./gamePageDetails')

const conflict = (code,message) => { throw new ApiError(409,code,message) }
const favorites = 'userProfile.favorites.mediaFavorites'
const favoriteKey = favorites+'.media.entityRef.key'
const social = id => ({$or:[{catalogEntityId:id,source:'OMNILIST',mediaType:'GAME'},{'entityRef.key':gameRef(id).key},
    {source:'OMNILIST',mediaType:'GAME',sourceId:String(id)}]})

// Combining untouched installation records is intentionally more restrictive
// than an administrator's duplicate decision. It cannot move public activity.
async function hasPageActivity(id,session) {
    return Boolean(await User.exists({[favoriteKey]:gameRef(id).key}).session(session) ||
        await Review.exists(social(id)).session(session) ||
        await Discussion.exists(social(id)).session(session) ||
        await Suggestion.exists({entityId:id}).session(session))
}

async function redirectActivity(work,target,page,session) {
    const from = work._id, to = target._id
    const old = gameRef(from), ref = gameRef(to)
    if (await User.exists({[favoriteKey]:{$all:[old.key,ref.key]}}).session(session)) {
        conflict('personal_reconciliation_required','Both pages are favorites for the same person. Keep both until they choose one.')
    }
    // Preserve the original favorite slot and its order, post IDs, comments,
    // authors, timestamps and text. Only the catalog reference changes.
    const slot = favorites+'.$[entry].media.'
    await User.updateMany({[favoriteKey]:old.key},{$set:{
        [slot+'id']:String(to),[slot+'catalogEntityId']:String(to),[slot+'entityRef']:ref,
        [slot+'title']:{english:page.title,userPreferred:page.title},
    }},{session,arrayFilters:[{'entry.media.entityRef.key':old.key}],timestamps:false})
    for (const Model of [Review,Discussion]) {
        await Model.updateMany(social(from),{$set:{catalogEntityId:to,sourceId:String(to),entityRef:ref}},
            {session,timestamps:false})
    }
    // A collision on the per-user suggestion index aborts the transaction.
    // Never silently discard a rejection in favor of a pending suggestion.
    await Suggestion.updateMany({entityId:from},{$set:{entityId:to}},{session,timestamps:false})
}

async function redirectItems(work,target,session) {
    const from = work._id, to = target._id
    const linked = {$or:[{catalogEntityId:from},{mediaIdentityId:from}]}
    if (await Item.exists({$and:[linked,{$or:[
        {catalogEntityId:{$nin:[null,from]}},{mediaIdentityId:{$nin:[null,from]}},
    ]}]}).session(session)) {
        conflict('personal_reconciliation_required','A tracking row has conflicting page references. Review it before combining these entries.')
    }
    const binding = {catalogEntityId:to,mediaIdentityId:to}
    // Preserve third-party import IDs. Native OmniList rows also carry the
    // same ID in their list/export reference, which must follow the page.
    await Item.updateMany({...linked,source:'OMNILIST'},{$set:{...binding,entityRef:gameRef(to),
        sourceId:String(to),externalId:String(to)}},{session,timestamps:false})
    await Item.updateMany(linked,{$set:binding},{session,timestamps:false})
}

async function redirectGame(work,target,session) {
    const ids = [work._id,target._id]
    const sources = await Source.find({entityId:{$in:ids}}).session(session).lean()
    const refs = await Reference.find({owner:null,mediaId:{$in:ids}}).session(session).lean()
    for (const provider of ['F95','VNDB']) {
        const keys = new Set([...sources.filter(s=>s.source===provider),...refs.filter(r=>r.provider===provider)]
            .map(row=>row.externalId))
        if (keys.size > 1) conflict('source_conflict','These entries have different '+provider+' IDs. Review the releases and sources first.')
    }
    const previous = gamePageDetails(work,sources)
    const chosen = gamePageDetails(target,sources)
    if (previous.provenance.description.manual && chosen.provenance.description.manual &&
        previous.description !== chosen.description) {
        conflict('description_conflict','Both entries have different edited descriptions. Review those edits first.')
    }
    const overrides = {...target.overrides}
    if (syntheticGameTitle(target)) delete overrides.title
    if (previous.provenance.description.manual && !chosen.provenance.description.manual && overrides.description == null) {
        overrides.description = previous.description
    }
    // Recompute from both pages' evidence, preserving the chosen ID and all
    // prior public names. No provider is inferred from the title comparison.
    const title = chosen.missing.includes('title') && !previous.missing.includes('title') ? previous.title : target.title
    const basis = {...target,title,overrides,developer:target.developer || work.developer}
    const page = gamePageDetails(basis,sources.map(s=>({...s,entityId:target._id})),
        {extraAliases:[work.title,previous.title,...previous.aliases,chosen.title]})
    const fields = {title:page.title,workState:page.workState,aliases:page.aliases,overrides,
        titleKeys:[...new Set([...page.titleKeys,...(work.titleKeys ?? [])])]}
    // Carry the original classification into a blank intake. An editor can
    // deliberately remove the default VN classification on an existing page.
    const blankIntake = target.identityRevision === 1 && target.workState === 'details-under-review' &&
        !chosen.provenance.title.manual && !chosen.provenance.description.manual &&
        !sources.some(row=>String(row.entityId) === String(target._id))
    if ((!target.identityRevision || blankIntake) && !target.classifications?.length && work.classifications?.length) {
        fields.classifications = work.classifications
    }
    if (page.developer) fields.developer = page.developer
    if (!target.gameEngine && work.gameEngine) fields.gameEngine = work.gameEngine
    if (!target.packageCover && work.packageCover) fields.packageCover = work.packageCover
    await redirectItems(work,target,session)
    await redirectActivity(work,target,page,session)
    await Source.updateMany({entityId:work._id},{$set:{entityId:target._id}},{session,timestamps:false})
    await Entity.updateOne({_id:target._id},{$set:fields,$inc:{identityRevision:1}},{session,runValidators:true})
}

module.exports = {redirectGame,hasPageActivity}
