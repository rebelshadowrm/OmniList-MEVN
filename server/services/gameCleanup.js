const {array,invalid,shape} = require('../utils/companionInput')
const {verifiedGameSource,gamePageDetails} = require('./gamePageDetails')
const {Change,GameSourceClaim,Reference} = require('../models/companion')
const {externalId} = require('./desktopInventory')
const Source = require('../models/entitySource')
const Entity = require('../models/catalogEntity')
const Item = require('../models/mediaListItem')
const {Observation} = require('../models/discovery')
const {Artwork} = require('../models/pageArchive')
const {own} = require('./pageArtwork')

// Independent of watchlist rows, import receipts, and historical sync deltas.
// Only the exact source on a single shared work can substantiate a claim.
async function read(ownerId,body,{desktop=false}={}) {
    const {threads} = shape(body,['threads'],'cleanup query')
    const requested = array(threads,100,externalId,'F95 threads')
    if (!requested.length || new Set(requested).size !== requested.length) invalid('distinct F95 threads')
    const filter = {domain:'GAME',provider:'F95',externalId:{$in:requested}}
    const [sources,claims,refs,interests] = await Promise.all([
        Source.find({source:'F95',externalId:filter.externalId}).select('entityId source externalId url lastSuccessAt metadata').lean(),
        GameSourceClaim.find({owner:ownerId,...filter}).select('trackingId externalId').lean(),
        Reference.find({owner:{$in:[null,ownerId]},...filter}).select('mediaId externalId').lean(),
        desktop ? [] : Observation.find({user:ownerId,provider:'F95',kind:'discovered',state:'watchlist',
            decision:{$ne:'rejected'},threadId:filter.externalId}).select('threadId entityId rejectedEntities revision').lean(),
    ])
    const ids = [...sources.map(source => source.entityId),...refs.map(ref => ref.mediaId)]
    const [works,items] = await Promise.all([
        Entity.find({_id:{$in:ids},kind:{$in:['GAME','AVN','VN',null]},provisionalOwner:null,mergedInto:null})
            .select('title overrides workState').lean(),
        Item.find({user:ownerId,mediaType:'GAME',$or:[{catalogEntityId:{$in:ids}},{mediaIdentityId:{$in:ids}},
            {_id:{$in:claims.map(row => row.trackingId)}}]})
            .select('catalogEntityId +mediaIdentityId +companionPrivate status').lean(),
    ])
    const hashes=sources.flatMap(row=>own.test(row.metadata?.image)?[row.metadata.image.split('/').at(-1)]:[])
    const images = new Set(hashes.length ? await Artwork.distinct('_id',{_id:{$in:hashes}}) : [])
    const changes = await Change.find({owner:ownerId,type:'tracking',resourceId:{$in:items.map(item => item._id)},deleted:false})
        .select('sequence resourceId value.media.id').lean()
    const rows = requested.map(thread => {
        const source = sources.find(row => row.externalId === thread)
        const linked = refs.filter(row => row.externalId === thread)
        const claimed = claims.filter(row => row.externalId === thread)
        const targets = new Set(linked.map(row => String(row.mediaId)))
        if (source) targets.add(String(source.entityId))
        const matches = items.filter(item => targets.has(String(item.catalogEntityId)) ||
            targets.has(String(item.mediaIdentityId)) ||
            (!desktop || !source) && claimed.some(row => String(row.trackingId) === String(item._id)))
        if (targets.size > 1 || matches.length > 1) return {thread,state:'ambiguous'}
        const [item] = matches
        const work = source && works.find(row => String(row._id) === String(source.entityId))
        if (!source && !item && !targets.size && !claimed.length) return {thread,state:'missing'}
        if (!work || !verifiedGameSource(source) || !desktop && work.workState === 'details-under-review' ||
            !desktop && claimed.some(row => String(row.trackingId)!==String(item?._id)) ||
            item && (String(item.catalogEntityId ?? item.mediaIdentityId) !== String(work._id) ||
                item.catalogEntityId && item.mediaIdentityId && String(item.catalogEntityId) !== String(item.mediaIdentityId))) {
            return {thread,state:'unverified'}
        }
        const mediaId = String(work._id)
        const meta = source.metadata
        const missing = []
        if (typeof meta.currentVersion!=='string' || !meta.currentVersion.trim()) missing.push('version')
        // A manual page summary cannot substitute for this exact thread's
        // archived details when Browser decides whether a tab can be closed.
        if (!gamePageDetails({_id:work._id},[source]).description) missing.push('description')
        if (meta.imageUnavailable || meta.image && (!own.test(meta.image) || !images.has(meta.image.split('/').at(-1)))) missing.push('artwork')
        const page = {thread,mediaId,verification:'verified',pageReady:!missing.length,missing,version:meta.currentVersion,
            ...(meta.developer && {creator:meta.developer}),
            title:work.overrides?.title || meta.title,archivedAt:source.lastSuccessAt,
            ...(desktop && {providerTitle:meta.title})}
        if (!item) {
            // Ready for private review without adding a public planning row.
            // A public page alone is not proof that this account saved it.
            const saved=interests.filter(r=>r.threadId===thread)
            const [row]=saved
            if (page.pageReady && saved.length===1 && (!row.entityId || String(row.entityId)===mediaId)
                && !row.rejectedEntities?.includes(mediaId)) {
                page.watchlist={id:String(row._id),revision:row.revision}
            }
            return {...page,state:'available'}
        }
        const trackingId = String(item._id)
        const change = changes.find(row => String(row.resourceId) === trackingId)
        if (!change || change.value?.media?.id !== mediaId) return {thread,state:'unverified'}
        return {...page,state:'tracked',trackingId,trackingRevision:change.sequence,
            claimed:claimed.some(row => String(row.trackingId) === trackingId),
            status:item.status ?? 'planning',visibility:item.companionPrivate ? 'private' : 'public'}
    })
    if (desktop) {
        // A cached search never confers tracking or permission to close a tab.
        const missing = rows.filter(row => row.state === 'missing')
        if (missing.length) {
            const cached = await require('./gameCatalog').cachedF95Titles(missing.map(row => row.thread))
            for (const row of missing) if (cached.has(row.thread)) row.cachedProvider = cached.get(row.thread)
        }
    }
    return {revision:1,ownerId,rows}
}
module.exports = {read}
