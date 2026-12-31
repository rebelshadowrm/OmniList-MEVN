const Catalog = require('./companionCatalog')
const Companion = require('./companion')
const Entity = require('../models/catalogEntity')
const Item = require('../models/mediaListItem')
const {Page} = require('../models/pageArchive')
const pages = require('./pageArchive')
const {own,publicImage} = require('./pageArtwork')
const {ApiError, invalid} = require('../utils/companionInput')
const {canonicalEntityRef} = require('../utils/entityRef')
const {comics, catalogTitleLimit, publicAliases, publicText, titleKey} = require('../utils/readingTitle')

const supported = {ANIME:'ANILIST', MANGA:'ANILIST', BOOK:'OPENLIBRARY', TV:'TMDB', MOVIE:'TMDB'}
const imageHosts = new Set(['s3.anilist.co', 's4.anilist.co', 'image.tmdb.org', 'covers.openlibrary.org'])

function websiteRef(domain, provider, id) {
    if (supported[domain] !== provider && !(provider === 'MAL' && ['ANIME','MANGA'].includes(domain))) {
        invalid('catalog source for this media type')
    }
    const externalId = String(id ?? '').trim().replace(provider === 'OPENLIBRARY' ? /^\/works\// : /^$/, '')
    if (!(provider === 'OPENLIBRARY' ? /^OL[1-9]\d*W$/ : /^[1-9]\d{0,17}$/).test(externalId)) invalid('catalog ID')
    return canonicalEntityRef({provider, domain, externalId})
}

function description(value) {
    if (typeof value !== 'string') return undefined
    try { return publicText(value.replace(/\s+/gu, ' '), 4000) } catch { return undefined }
}

function cover(value) {
    try {
        const url = new URL(value)
        if (url.protocol === 'https:' && imageHosts.has(url.hostname) && !url.port && !url.username && !url.password) {
            return url.origin + url.pathname
        }
    } catch { /* The public page can use its built-in cover fallback. */ }
}

function cleanTerms(values, limit) {
    if (!Array.isArray(values)) return []
    return [...new Set(values.flatMap(value => {
        try { return [publicText(value, limit)] } catch { return [] }
    }))]
}

function snapshotFor(row, details = {}) {
    if (!details || typeof details !== 'object' || Array.isArray(details)) invalid('public catalog evidence')
    const synopsis = description(details.synopsis)
    const format = cleanTerms([row.format], 80)[0]
    const image = cover(row.image)
    const genres = cleanTerms(row.genres, 80)
    const tags = cleanTerms(details.tags, 80)
    const creators = Array.isArray(details.creators) ? details.creators.flatMap(credit => {
        try { return [{name:publicText(credit?.name, 120), ...(credit?.role && {role:publicText(credit.role, 64)})}] }
        catch { return [] }
    }) : []
    const progressTotal = row.progressTotal ?? row.totalEpisodes
    return {...(synopsis && {description:synopsis}), ...(format && {format}), ...(image && {coverImage:{large:image}}),
        ...(genres.length && {genres}), ...(tags.length && {tags}), ...(creators.length && {creators}),
        ...(Number.isFinite(progressTotal) && progressTotal > 0 && {progressTotal}),
        ...(row.progressUnit && {progressUnit:row.progressUnit})}
}

async function saveWebsiteWork({owner, row, filter, ref, additionalRefs = [], evidence, update}) {
    const title = publicText(row.title, catalogTitleLimit)
    const aliases = publicAliases(evidence?.aliases ?? [], title).map(value => ({title:value, language:'und'}))
    const snapshot = snapshotFor(row, evidence)
    const rich = Boolean(snapshot.description || snapshot.creators?.length || snapshot.coverImage?.large)
    for (let attempt = 0; ; attempt++) {
        try {
            const result = await Companion.saveWebsiteTracking(owner, async session => {
                const media = await Catalog.ensureSharedWork({title, aliases, kind:ref.domain,
                    externalRefs:[ref, ...additionalRefs]}, session,
                {snapshot, workState:rich ? 'identified' : 'details-under-review'})
                await Catalog.fenceSharedWork(media._id, session)
                const candidates = await Item.find({user:owner, $or:[{catalogEntityId:media._id}, filter]})
                    .select('+companion +companionPrivate +playedVersion +installedVersion +savedVersion +notes +personalTags')
                    .limit(2).session(session)
                if (candidates.length > 1) {
                    throw new ApiError(409, 'duplicate_tracking', 'Reconcile the existing list rows before adding this work.')
                }
                const current = candidates[0]
                if (current?.catalogEntityId && String(current.catalogEntityId) !== String(media._id)) {
                    throw new ApiError(409, 'identity_conflict', 'This tracking row already belongs to another work.')
                }
                const item = current ?? new Item({...row, title, image:snapshot.coverImage?.large ?? '',
                    genres:snapshot.genres ?? [], format:snapshot.format, user:owner})
                if (update) await update(current)
                item.catalogEntityId = media._id
                item.mediaIdentityId = media._id
                await item.save({session})
                await pages.queue(ref,media._id,session)
                return {item, media, created:!current}
            })
            // No remote requests in the tracking transaction. Reuse the page
            // just viewed or let the bounded repair queue fetch its exact ID.
            // The repair job is already durable. Artwork downloads must not
            // delay the account receipt or cause a committed add to time out.
            void pages.onSave(ref,result.binding.mediaId,snapshot).catch(()=>{})
            return result
        } catch (error) {
            if (error.code !== 'concurrent_change' || attempt >= 2) throw error
        }
    }
}

async function websiteSnapshot(ref,{full=false,refresh=false}={}) {
    const matches = await Catalog.exact(null, {externalRefs:[ref]}, null, true)
    const [media] = matches
    if (matches.length!==1 || media.provisionalOwner) return null
    return loadSnapshot(media,await Catalog.serialize(media,null),ref,{full,refresh})
}

// Both a connector ID and an OmniList ID resolve to this same public projection.
async function loadSnapshot(media,work,ref,{full=false,refresh=false}={}) {
    const archived = await Page.find({mediaId:work.id}).sort({savedAt:-1}).lean()
    const saved = savedProjection(media,work,ref,archived)
    if (!ref || !refresh && (!full || saved.archive)) return saved
    const page = archived.find(row=>row._id===ref.key)
    if (!refresh && page?.nextAttempt>Date.now()) return saved
    const repair = pages.repair(ref,work.id,{refresh,base:saved}).then(
        updated => savedProjection(media,work,ref,[updated,...archived.filter(row=>row._id!==ref.key)]),
        async () => {
            if (!page?.savedAt) await pages.queue(ref,work.id).catch(()=>{})
            if (refresh) throw new ApiError(503,'refresh_unavailable','Refresh unavailable. The last saved page is still available.')
            return saved
        })
    if (refresh) return repair
    // Reuse a warm in-flight archive, but never hold a saved page open for
    // a cold provider or an entire batch of artwork. Repair continues safely.
    let timer
    try {
        return await Promise.race([repair, new Promise(resolve => {
            timer = setTimeout(resolve, 750, saved)
        })])
    } finally {
        clearTimeout(timer)
    }
}

// The canonical URL can use AniList while another verified source already has
// the artwork and synopsis. Keep that attribution separate from the route ID.
function savedProjection(media,work,ref,archived) {
    const base = projectSnapshot(media,work,ref)
    const keys = new Set((work.externalRefs??[]).map(row=>canonicalEntityRef(row).key))
    // Reviewed editorial records are keyed to this exact OmniList work. They
    // supply metadata without claiming an external ID or joining list rows.
    keys.add(canonicalEntityRef({provider:'OMNILIST',domain:work.kind,externalId:work.id}).key)
    const candidates = archived.filter(row=>row?.detail && String(row.mediaId)===work.id)
    const page = candidates.find(row=>row._id===ref?.key) ??
        candidates.find(row=>keys.has(row._id) && row.reference?.key===row._id)
    if (!page) return withReadingCoverage(applyOverrides(media,base))
    const detail = pages.project({...base,entityRef:page.reference},page)
    if (page._id!==base.entityRef.key) {
        Object.assign(detail,{id:base.id,source:base.source,mediaType:base.mediaType,entityRef:base.entityRef,
            linkedSources:[page.reference,base.entityRef]})
    }
    if (comics.includes(work.kind) || work.kind==='ANIME') {
        // A sparse preferred source must not hide useful fields on another
        // verified edition record. Never substitute another ID or chapter count.
        for (const alternate of candidates) {
            if (alternate === page || alternate.reference?.key !== alternate._id || !keys.has(alternate._id)) continue
            const extra = alternate.detail
            const poster = coverPath(extra)
            let used = false
            if (poster && (!coverPath(detail) || (own.test(poster) && !own.test(coverPath(detail))))) {
                detail.coverImage = {large:poster}
                used = true
            }
            if (!hasSynopsis(detail) && hasSynopsis(extra)) {
                detail.description = extra.description
                used = true
            }
            for (const field of ['bannerImage','genres','tags','creators','synonyms','externalLinks']) {
                if (!detail[field]?.length && extra[field]?.length) {
                    detail[field] = extra[field]
                    used = true
                }
            }
            if (used) {
                detail.linkedSources ??= [base.entityRef]
                detail.linkedSources.push(alternate.reference)
                if (extra.requiresAgeGate) detail.requiresAgeGate = true
            }
        }
    }
    return withReadingCoverage(applyOverrides(media,detail))
}

const hasSynopsis = detail => typeof detail.description === 'string' &&
    !/^(?:unknown|no synopsis available(?: yet)?[.]?|n[\/]a)?$/i.test(detail.description.replace(/<[^>]*>/g,'').trim())

function coverPath(detail) {
    for (const size of ['large','extraLarge','medium']) {
        const value = detail.coverImage?.[size]
        const path = own.test(value) ? value : publicImage(value)
        if (path) return path
    }
}

// Identity controls tracking and conflict resolution. Missing descriptive
// metadata never invalidates a known provider association or changes progress.
function withReadingCoverage(detail) {
    if (!comics.includes(detail.kind)) return detail
    const poster = coverPath(detail)
    if (poster) detail.coverImage = {...detail.coverImage,large:poster}
    const missing = []
    if (!poster) missing.push('cover')
    if (!hasSynopsis(detail)) missing.push('synopsis')
    detail.readingMetadata = {missing,coverArchived:own.test(poster)}
    return detail
}

function applyOverrides(media,detail) {
    if (media.overrides?.title) detail.title={...detail.title,english:media.overrides.title,userPreferred:media.overrides.title}
    if (media.overrides?.description) detail.description=media.overrides.description
    return detail
}

function projectSnapshot(media, identity, ref) {
    const {description, format, coverImage, genres, tags, creators, progressTotal, progressUnit} = media.snapshot??{}
    ref ??= canonicalEntityRef({provider:'OMNILIST',domain:identity.kind,externalId:identity.id})
    return {...identity, id:ref.externalId, workId:identity.id, mediaType:identity.kind, source:ref.provider, entityRef:ref,
        workState:media.workState, title:{english:identity.title, userPreferred:identity.title},
        description:description??media.publication?.editionDetails?.description,
        format, coverImage:coverImage ?? {large:''}, genres:genres ?? [], tags:tags?.map(name => typeof name==='string'?{name}:name),
        creators:creators??media.publication?.editionDetails?.creatorCredits, progressTotal, progressUnit,
        synonyms:identity.aliases.map(alias => alias.title)}
}

function terms(value) {
    return String(value??'').split(',').map(s=>s.trim()).filter(s=>s&&s.length<=100).slice(0,20)
}

async function searchWebsiteSnapshots(domain,term,options={}) {
    const query = {kind:domain==='MANGA'?{$in:comics}:domain,provisionalOwner:null,mergedInto:null}
    const pattern = term.replace(/[.*+?^$()|[\]{}\\]/g,'\\$&')
    const limit = Math.min(20,Math.max(1,Number.parseInt(options.limit)||20))
    const page = Math.min(1000,Math.max(1,Number.parseInt(options.page)||1))
    const include = terms(options.genre),exclude = terms(options.exclude)
    const match = {}
    if (term) {
        match.$or=['title','overrides.title','aliases.title','cached.detail.title.english','cached.detail.title.romaji',
            'cached.detail.title.native','cached.detail.synonyms'].map(field=>({[field]:{$regex:pattern,$options:'i'}}))
        match.$or.push({titleKeys:titleKey(term)})
    }
    if (include.length || exclude.length) {
        match.genres={...(include.length&&{$all:include}),...(exclude.length&&{$nin:exclude})}
        // A title-only reference cannot establish the absence of a genre.
        if (exclude.length) match['genres.0']={$exists:true}
    }
    if (/^\d{4}$/.test(options.year)) match.year=Number(options.year)
    const order=String(options.sort??'').toLowerCase()
    const sort = /score|rating|vote_average/.test(order)?{'cached.detail.averageScore':-1}:
        /popularity|trending/.test(order)?{'cached.detail.popularity':-1}:
            /date|year|recent|^new$/.test(order)?{year:-1}:order==='old'?{year:1}:{}
    // Page through public media once, including titles still awaiting a connector.
    // Never use tracking entries or personal reading sources as catalog results.
    const hits = await Entity.aggregate([
        {$match:query},
        {$lookup:{from:Page.collection.name,localField:'_id',foreignField:'mediaId',as:'pages',
            pipeline:[{$match:{savedAt:{$type:'date'}}},{$sort:{savedAt:-1}},{$limit:1},
                {$project:{'detail.genres':1,'detail.title':1,'detail.synonyms':1,'detail.startDate.year':1,
                    'detail.averageScore':1,'detail.popularity':1,savedAt:1}}]}},
        {$set:{cached:{$first:'$pages'}}},
        {$set:{genres:{$setUnion:[{$ifNull:['$snapshot.genres',[]]},{$ifNull:['$cached.detail.genres',[]]}]},
            year:{$ifNull:['$cached.detail.startDate.year','$snapshot.startDate.year']}}},
        {$match:match},{$project:{_id:1,year:1,'cached.detail.averageScore':1,'cached.detail.popularity':1,
            detailed:{$or:[{$eq:[{$type:'$cached.savedAt'},'date']},{$eq:[{$type:'$snapshot'},'object']}]}}},
        {$sort:{...sort,detailed:-1,_id:1}},{$skip:(page-1)*limit},{$limit:limit},
        {$project:{_id:1}},
    ]).option({maxTimeMS:3500})
    if (!hits.length) return []
    const docs=await Entity.find({...query,_id:{$in:hits.map(row=>row._id)}}).lean()
    // The list grid does not need the complete cast, staff, image registry,
    // recommendations or episode histories. Project in Mongo, before transfer.
    const pagesQuery = Page.find({mediaId:{$in:docs.map(row=>row._id)},savedAt:{$ne:null}}).sort({savedAt:-1})
    if (options.cards==='1') pagesQuery.select('mediaId reference savedAt revision detail.title detail.description '+
        'detail.coverImage detail.averageScore detail.genres detail.format detail.progressUnit detail.progressDisplay '+
        'detail.progressTotal detail.episodes detail.chapters detail.volumes detail.pages detail.seasons detail.runtime '+
        'detail.nextAiringEpisode detail.requiresAgeGate detail.synonyms')
    const [catalog,archived] = await Promise.all([Catalog.describeAll(docs,null),pagesQuery.lean()])
    const results=hits.flatMap(({_id})=>{
        const work=catalog.get(String(_id))
        if (!work) return []
        const media=docs.find(row=>String(row._id)===String(_id))
        return [{work,media,ref:detailReference(work)}]
    })
    return results.map(({work,media,ref})=>{
        const detail=savedProjection(media,work,ref,archived)
        // Other providers' numbers must never be routed or saved as AniList IDs.
        if (ref?.provider!==supported[domain]) detail.id=work.id
        return detail
    })
}

function detailReference(work) {
    const ref=work.externalRefs.find(row=>row.provider===supported[row.domain]) ??
        work.externalRefs.find(row=>require('./readingPage').supported(row.provider)) ??
        work.externalRefs.find(row=>row.provider==='MAL' && ['ANIME','MANGA'].includes(row.domain))
    return ref && canonicalEntityRef(ref)
}

async function workSnapshot(media,work,{full=false,refresh=false}={}) {
    if (['GAME','VN','AVN'].includes(work.kind)) {
        const {gamePageDetails} = require('./gamePageDetails')
        const sources = await require('../models/entitySource').find({entityId:media._id}).lean()
        const {description} = gamePageDetails(media,sources)
        const snapshot = {...media.snapshot}
        if (description) snapshot.description = description
        else delete snapshot.description
        return snapshot
    }
    return loadSnapshot(media,work,detailReference(work),{full,refresh})
}

module.exports = {supported, websiteRef, saveWebsiteWork, websiteSnapshot, searchWebsiteSnapshots,workSnapshot,savedProjection,detailReference}
