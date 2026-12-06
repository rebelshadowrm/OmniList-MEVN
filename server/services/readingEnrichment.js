const {connection} = require('mongoose')
const Catalog = require('./companionCatalog')
const {array, choice, invalid, readingKinds, shape, string} = require('../utils/companionInput')
const maxChoices = 6
const maxStaged = 12
const comicKinds = new Set(['MANGA','MANHWA','MANHUA','WEBCOMIC'])

const loopback = address => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address)

function available(address) {
    if (process.env.OMNILIST_LOCAL_READING_ENRICHMENT !== '1' || !loopback(address) || connection.readyState !== 1) return false
    const options = connection.getClient().options
    return !options.srvHost && options.hosts?.length > 0 && options.hosts.every(host => loopback(host.host))
}

function publicTitle(value) {
    const title = string(value, 180, 'public reading title')
    if (!/\p{L}/u.test(title) || /[\p{Cc}\p{Cf}<>\\]|:\/\/|\b(?:https?|ftp|file):|\bwww\.|(?:[a-z0-9-]+\.)+[a-z]{2,24}\/|\b(?:token|password|cookie)\s*=/iu.test(title)) {
        invalid('public reading title')
    }
    return title
}

function consent(value) {
    const input = shape(value, ['title', 'aliases', 'kind', 'confirmed'], 'enrichment consent')
    if (input.confirmed !== true) invalid('public title confirmation')
    const title = publicTitle(input.title)
    const aliases = input.aliases === undefined ? [] : array(input.aliases, 4, publicTitle, 'public aliases')
    const seen = new Set([title.normalize('NFKC').toLowerCase()])
    return {title, aliases: aliases.filter(value => {
        const key = value.normalize('NFKC').toLowerCase()
        if (seen.has(key)) return false
        seen.add(key)
        return true
    }), kind:choice(input.kind, readingKinds, 'reading kind'), provenance:'owner-confirmed-public-title'}
}

// Project at this boundary, even when the input came from a typed document.
const publicInput = ({title, aliases, kind, provenance}) => ({title, aliases: aliases ?? [], kind, provenance})
const publicProviders = new Set(['ANILIST','MYANIMELIST','WEBTOON','VIZ','MANGABAKA','MANGADEX','MANGAUPDATES',
    'KITSU','BANGUMI','KAKAO_PAGE','TAPPYTOON','SEVEN_SEAS','NAVER','TAPAS','TENCENT','KUAIKAN','COMIKEY'])
function proposal(media, kind) {
    if (!media || media.provisional || (kind === 'visual' ? !comicKinds.has(media.kind) : media.kind !== kind)) return null
    const references = media.externalRefs.filter(ref => publicProviders.has(ref.provider) &&
        /^[a-z\d][a-z\d._-]{0,127}$/i.test(ref.externalId)).slice(0, 8)
    if (!references.length) return null
    const stored = media.publication.editionDetails
    const text = (value, max) => typeof value === 'string' && value.length <= max &&
        !/[\u0000-\u001f\u007f]|https?:\/\//i.test(value) && value.trim()
    const details = stored && {
        creators:Array.isArray(stored.creators) ? stored.creators.slice(0,8).map(name=>text(name,120)).filter(Boolean) : [],
        ...(/^[A-Z]{2}$/.test(stored.country) && {country:stored.country}),
        ...(text(stored.description,350) && {description:text(stored.description,350)}),
        ...(stored.chapterCountBasis === 'publisher-series-total' && Number.isSafeInteger(stored.chapterCount) &&
            stored.chapterCount > 0 && stored.chapterCount <= 100000 && {chapterCount:stored.chapterCount,chapterCountBasis:stored.chapterCountBasis}),
    }
    return {id:media.id, revision:media.revision, title:media.title, kind:media.kind,
        aliases:media.aliases.slice(0,8), publication:{status:media.publication.status,
            ...(details && {editionDetails:details}),
            references:(media.publication.references ?? []).slice(0,4)},
        provenance:{source:'OmniList catalog', references}}
}
const keysFor = candidate => ['OMNILIST:'+candidate.id, ...candidate.provenance.references.map(ref => `${ref.provider}:${ref.domain}:${ref.externalId}`)]

async function resolve(input, rejected, session) {
    const {title, aliases, kind} = publicInput(input)
    const candidates = new Map()
    for (const name of [title,...aliases]) {
        const {matches,truncated} = await Catalog.matchPublicReading(name, session)
        if (truncated) return {state:'ambiguous'}
        for (const media of matches) {
            const candidate = proposal(media,kind)
            if (candidate && !keysFor(candidate).some(key => rejected.includes(key))) candidates.set(candidate.id,candidate)
        }
    }
    if (!candidates.size) return {state:'unmatched'}
    if (candidates.size > maxChoices) return {state:'ambiguous'}
    if (candidates.size > 1) return {state:'review',choices:[...candidates.values()].map(choiceFor)}
    const candidate = candidates.values().next().value
    return {state:'review',target:candidate.id,identityRevision:candidate.revision}
}

const choiceFor = candidate => ({target:candidate.id,identityRevision:candidate.revision})
const savedChoices = job => job.choices ?? (job.target ? [{target:job.target,identityRevision:job.identityRevision}] : [])
module.exports = {available,consent,publicInput,proposal,keysFor,resolve,choiceFor,savedChoices,maxChoices,maxStaged}
