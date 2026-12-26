// Only the approved Desktop knows the original installation keys. Never
// accept a pair of catalog IDs, a shared title or a folder name as authority.
const Catalog = require('./companionCatalog')
const {hasPageActivity} = require('./gameDuplicates')
const Device = require('../models/companionDevice')
const Entity = require('../models/catalogEntity')
const Item = require('../models/mediaListItem')
const {Collection, GameHistory, GameSourceClaim, Receipt} = require('../models/companion')
const {Types} = require('mongoose')
const {ApiError, invalid, shape, id, revision, array} = require('../utils/companionInput')

const text = value => (value ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ')
function request(body) {
    const ids = new Set(), keys = new Set()
    function entry(raw) {
        const row = shape(raw,['trackingId','baseRevision','localKey'],'installation')
        const trackingId = id(row.trackingId)
        const baseRevision = revision(row.baseRevision)
        if (typeof row.localKey !== 'string' || !/^desktop-install:[a-f0-9]{64}$/.test(row.localKey) ||
            ids.has(trackingId) || keys.has(row.localKey)) invalid('unique installation')
        ids.add(trackingId)
        keys.add(row.localKey)
        return {trackingId,baseRevision,localKey:row.localKey}
    }
    const {groups} = shape(body,['groups'],'copy groups')
    const parsed = array(groups,25,raw=>{
        const group = shape(raw,['keep','copies'],'copy group')
        const keep = entry(group.keep)
        const copies = array(group.copies,24,entry,'copies')
        if (!keep.baseRevision || !copies.length) invalid('copy group')
        return {keep,copies}
    },'copy groups')
    if (!parsed.length || ids.size > 50) invalid('copy groups')
    return parsed
}

function untouched(item, target) {
    return !item.companion?.statusChosen && !item.companionPrivate && !item.privateExactResume &&
        Object.keys(item.companion ?? {}).every(field => field === 'gameIntake') &&
        !item.playedVersion && !item.savedVersion && !item.notes && !item.personalTags?.length &&
        item.progressVolumes == null && [item.rating,item.progress,item.progressTotal,item.totalEpisodes].every(v=>v == null || v === -1) &&
        (item.status === 'planning' || item.status === 'playing' && target.status === 'playing')
}

async function combine(owner, device, key, body, {mutate,gameIntakeKey,selected}) {
    const groups = request(body)
    const authorize = async session => {
        const result = await Device.updateOne({_id:device.id,owner,sessionVersion:device.sessionVersion,
            clientId:'omnilist-desktop',state:'active',expiresAt:{$gt:new Date()}},{$inc:{gameRefreshFence:1}},{session})
        if (!result.matchedCount) throw new ApiError(403,'invalid_session','An active Desktop is required')
    }
    return mutate(owner,key,{groups},'installed-game-copies',async (context,tracking)=>{
        const {session} = context
        async function read(row) {
            const current = await tracking.get(row.trackingId)
            const proof = gameIntakeKey(owner,row.localKey)
            const original = await Entity.findOne({workIntakeKey:proof,kind:'GAME',provisionalOwner:null})
                .select('+workIntakeKey +packageCover').session(session).lean()
            if (!original) return null
            if (!current) {
                // After a lost response the old tracking row is absent. A zero
                // revision can only verify an existing redirect, never write it.
                if (row.baseRevision || !original.mergedInto) return null
                const retired = await Receipt.exists({owner,retiredGames:{$elemMatch:{
                    'item._id':new Types.ObjectId(row.trackingId),'item.catalogEntityId':original._id,
                    'item.companion.gameIntake':proof,
                }}}).session(session)
                if (!retired) return null
                return {original,redirect:await Catalog.byId(null,original._id,session)}
            }
            const media = current.value.media
            if (current.sequence !== row.baseRevision || media.provisional || media.kind !== 'GAME' ||
                current.value.visibility !== 'public') return null
            const item = await Item.findOne({_id:row.trackingId,user:owner,catalogEntityId:media.id,
                mediaIdentityId:media.id,'companion.gameIntake':proof}).select(selected+' +privateExactResume')
                .session(session).lean()
            const resolved = original.mergedInto ? await Catalog.byId(null,original.mergedInto,session) : original
            if (!item || String(resolved?._id) !== media.id) return null
            return {item,original,media}
        }
        async function check(group, keep) {
            if (!keep?.item || !text(keep.original.title) || text(keep.original.title)==='unidentified game') return null
            const pending = []
            for (const row of group.copies) {
                const source = await read(row)
                if (!source) return null
                if (!source.item) {
                    if (String(source.redirect?._id) !== keep.media.id) return null
                    continue
                }
                const {original,media,item} = source
                if (original.mergedInto || media.id === keep.media.id || media.workState !== 'details-under-review' ||
                    media.externalRefs.length || !untouched(item,keep.item) || original.snapshot || original.publication || original.packageCover ||
                    original.aliases?.length || original.classifications?.length || original.adult !== 'unknown' ||
                    original.overrides?.description || original.overrides?.title && original.overrides.title !== original.title ||
                    original.metadataSnapshot?.attribution || original.identityRevision > 2 ||
                    text(original.title) !== text(keep.original.title) ||
                    original.gameEngine && original.gameEngine !== keep.original.gameEngine ||
                    original.developer && text(original.developer) !== text(keep.original.developer)) return null
                if (await Item.exists({_id:{$ne:item._id},$or:[{catalogEntityId:media.id},{mediaIdentityId:media.id}]}).session(session) ||
                    await Collection.exists({mediaIds:media.id}).session(session) ||
                    await GameHistory.exists({trackingId:item._id}).session(session) ||
                    await GameSourceClaim.exists({trackingId:item._id}).session(session) ||
                    await hasPageActivity(original._id,session)) return null
                pending.push(source)
            }
            return pending
        }
        const results = []
        for (const group of groups) {
            const keep = await read(group.keep)
            const pending = await check(group,keep)
            const id = group.keep.trackingId
            if (!pending) {
                results.push({state:'review',id,revision:0})
                continue
            }
            if (pending.length) await Catalog.fenceSharedWork(keep.media.id,session)
            for (const {item,original,media} of pending) {
                await Catalog.fenceSharedWork(media.id,session)
                const moved = await Entity.updateOne({_id:original._id,mergedInto:null,identityRevision:media.revision,
                    workIntakeKey:original.workIntakeKey,workState:'details-under-review'},
                    {$set:{mergedInto:keep.media.id},$inc:{identityRevision:1}},{session})
                // Keep the complete prior record privately in the same atomic
                // receipt as the redirect and the ordinary sync tombstone.
                context.retiredGames ??= []
                context.retiredGames.push({item,retainedTrackingId:keep.item._id,retainedMediaId:keep.media.id,
                    originalRevision:media.revision,retiredAt:new Date()})
                if (!moved.matchedCount || !(await Item.deleteOne({_id:item._id,user:owner,catalogEntityId:original._id},
                    {session})).deletedCount) throw new ApiError(409,'concurrent_change','Refresh the game before combining copies.')
            }
            results.push({state:'combined',type:'tracking',id,mediaId:keep.media.id,copies:group.copies.map(row=>row.trackingId)})
        }
        return results
    },authorize)
}

module.exports = {combine,untouched}
