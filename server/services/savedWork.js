const Catalog = require('./companionCatalog')
const Companion = require('./companion')
const Entity = require('../models/catalogEntity')
const Item = require('../models/mediaListItem')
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
            return await Companion.saveWebsiteTracking(owner, async session => {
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
        } catch (error) {
            if (error.code !== 'concurrent_change' || attempt >= 2) throw error
        }
    }
}

async function websiteSnapshot(ref) {
    const [media] = await Catalog.exact(null, {externalRefs:[ref]}, null, true)
    if (!media?.snapshot) return null
    return projectSnapshot(media, await Catalog.serialize(media, null), ref)
}

function projectSnapshot(media, identity, ref) {
    const {description, format, coverImage, genres, tags, creators, progressTotal, progressUnit} = media.snapshot
    return {...identity, id:ref.externalId, workId:identity.id, mediaType:identity.kind, source:ref.provider, entityRef:ref,
        workState:media.workState, title:{english:identity.title, userPreferred:identity.title},
        description, format, coverImage:coverImage ?? {large:''}, genres:genres ?? [], tags:tags?.map(name => ({name})),
        creators, progressTotal, progressUnit,
        synonyms:identity.aliases.map(alias => alias.title)}
}

async function searchWebsiteSnapshots(domain, term) {
    const keys = Catalog.catalogTitleKeys(domain,term)
    const docs = await Entity.find({kind:domain,provisionalOwner:null,mergedInto:null,snapshot:{$exists:true},
        titleKeys:{$in:[...new Set([...keys,titleKey(term)])]}}).sort('_id').limit(21).maxTimeMS(1500).lean()
    const catalog = await Catalog.describeAll(docs,null)
    return docs.flatMap(media => {
        const publicWork = catalog.get(String(media._id))
        const ref = publicWork.externalRefs.find(ref => ref.provider === supported[domain] && ref.domain === domain)
        return ref ? [projectSnapshot(media,publicWork,canonicalEntityRef(ref))] : []
    })
}

module.exports = {supported, websiteRef, saveWebsiteWork, websiteSnapshot, searchWebsiteSnapshots}
