const Catalog = require('./companionCatalog')
const Companion = require('./companion')
const Entity = require('../models/catalogEntity')
const Item = require('../models/mediaListItem')
const {Page} = require('../models/pageArchive')
const pages = require('./pageArchive')
const {ApiError, invalid} = require('../utils/companionInput')
const {canonicalEntityRef} = require('../utils/entityRef')
const {catalogTitleLimit, publicAliases, publicText, titleKey} = require('../utils/readingTitle')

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
                return {item, media, created:!current}
            })
            // No remote requests in the tracking transaction. Reuse the page
            // just viewed or let the bounded repair queue fetch its exact ID.
            await pages.onSave(ref,result.binding.mediaId,snapshot).catch(()=>{})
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
    const base = projectSnapshot(media,await Catalog.serialize(media,null),ref)
    let page = await Page.findById(ref.key).lean()
    if (refresh || full && !page?.savedAt && (!page?.nextAttempt || +page.nextAttempt<=Date.now())) {
        try { page=await pages.repair(ref,base.workId,{refresh,base}) }
        catch {
            if (!page?.savedAt) await pages.queue(ref,base.workId).catch(()=>{})
            if (refresh) throw new ApiError(503,'refresh_unavailable','Refresh unavailable. The last saved page is still available.')
        }
    }
    return applyOverrides(media,pages.project(base,page))
}

function applyOverrides(media,detail) {
    if (media.overrides?.title) detail.title={...detail.title,english:media.overrides.title,userPreferred:media.overrides.title}
    if (media.overrides?.description) detail.description=media.overrides.description
    return detail
}

function projectSnapshot(media, identity, ref) {
    const {description, format, coverImage, genres, tags, creators, progressTotal, progressUnit} = media.snapshot??{}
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
    const query = {kind:domain,provisionalOwner:null,mergedInto:null}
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
    // Start with actual public catalog references, never private library items.
    // Filter and page before loading cast lists or serializing shared identities.
    const hits = await require('../models/companion').Reference.aggregate([
        {$match:{owner:null,provider:supported[domain],domain}},
        {$lookup:{from:Entity.collection.name,localField:'mediaId',foreignField:'_id',as:'work'}},
        {$unwind:'$work'},{$replaceWith:{$mergeObjects:['$work',{refKey:'$key'}]}},{$match:query},
        {$lookup:{from:Page.collection.name,localField:'refKey',foreignField:'_id',as:'pages'}},
        {$set:{cached:{$first:'$pages'}}},
        // Imported catalog identities can predate both kinds of detail. Their
        // attributed public titles remain searchable without loading a list row.
        {$match:{$or:[{snapshot:{$exists:true}},{'cached.savedAt':{$type:'date'}},
            {'metadataSnapshot.attribution':{$type:'string',$ne:''}}]}},
        {$set:{genres:{$setUnion:[{$ifNull:['$snapshot.genres',[]]},{$ifNull:['$cached.detail.genres',[]]}]},
            year:{$ifNull:['$cached.detail.startDate.year','$snapshot.startDate.year']}}},
        {$match:match},{$project:{_id:1,refKey:1,year:1,'cached.detail.averageScore':1,'cached.detail.popularity':1,
            detailed:{$or:[{$eq:[{$type:'$cached.savedAt'},'date']},{$eq:[{$type:'$snapshot'},'object']}]}}},
        {$sort:{...sort,detailed:-1,_id:1}},{$skip:(page-1)*limit},{$limit:limit},
        {$project:{_id:1,refKey:1}},
    ]).option({maxTimeMS:3500})
    if (!hits.length) return []
    const [docs,pagesByKey]=await Promise.all([
        Entity.find({...query,_id:{$in:hits.map(row=>row._id)}}).lean(),
        Page.find({_id:{$in:hits.map(row=>row.refKey)}}).lean(),
    ])
    const catalog = await Catalog.describeAll(docs,null)
    return hits.flatMap(({_id,refKey})=>{
        const media=docs.find(row=>String(row._id)===String(_id))
        const work=catalog.get(String(_id))
        const ref=work?.externalRefs.map(canonicalEntityRef).find(ref=>ref.key===refKey)
        if (!media || !ref) return []
        const base=projectSnapshot(media,work,ref)
        return [applyOverrides(media,pages.project(base,pagesByKey.find(row=>row._id===refKey)))]
    })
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
    const ref=work.externalRefs.find(row=>row.provider===supported[row.domain]) ??
        work.externalRefs.find(row=>require('./readingPage').supported(row.provider))
    if (!ref) return media.snapshot??{}
    const canonical=canonicalEntityRef(ref)
    if (full || refresh) {
        const detail=await websiteSnapshot(canonical,{full,refresh})
        if (detail?.workId===work.id && detail.archive) return {...media.snapshot,...detail}
    }
    const page=await Page.findOne({_id:canonical.key,mediaId:media._id}).lean()
    if (!page?.detail) return media.snapshot??{}
    const detail=applyOverrides(media,pages.project(projectSnapshot(media,work,canonical),page))
    return {...media.snapshot,...detail}
}

module.exports = {supported, websiteRef, saveWebsiteWork, websiteSnapshot, searchWebsiteSnapshots,workSnapshot}
