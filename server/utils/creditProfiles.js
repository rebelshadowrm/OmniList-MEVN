const {anilistRequest, normalizeSummary} = require('./anilistProvider')
const {tmdbRequest, normalizeTmdbSummary, movieDetail, tvDetail} = require('./tmdbProvider')

function catalogError(message, status, code) {
    return Object.assign(new Error(message), {status, code})
}

function visible(item, mature) {
    return mature === 'include' || item.requiresAgeGate !== true
}

function guardMatureDetail(item, mature) {
    if (!visible(item, mature)) throw catalogError('Mature profiles are unavailable.', 403, 'MATURE_CONFIRMATION_REQUIRED')
}

const cache = new Map()
const inFlight = new Map()
const pageSize = 24
const personFields = 'id name { full native alternative } image { large }'
const mediaFields = 'id type isAdult genres title { english romaji native } coverImage { large } format averageScore startDate { year }'

function numericId(value) {
    if (!/^[1-9]\d*$/.test(`${value}`) || !Number.isSafeInteger(Number(value)) || Number(value) > 2147483647) throw catalogError('Invalid profile identifier.', 400)
    return Number(value)
}

function profilePage(value = 1) {
    if (!/^\d+$/.test(`${value}`) || Number(value) < 1 || Number(value) > 100) throw catalogError('Invalid credit page.', 400)
    return Number(value)
}

async function cached(key, fetcher) {
    const hit = cache.get(key)
    if (hit?.expires > Date.now()) return hit.value
    if (inFlight.has(key)) return inFlight.get(key)
    const pending = fetcher().then(value => {
        if (cache.size >= 100) cache.delete(cache.keys().next().value)
        cache.set(key, {value, expires: Date.now() + 300000})
        return value
    }).finally(() => inFlight.delete(key))
    inFlight.set(key, pending)
    return pending
}

function biography(text = '') {
    return `${text ?? ''}`.replace(/~![\s\S]*?(?:!~|$)/g, '[Spoiler hidden]')
        .replace(/\[spoiler\][\s\S]*?(?:\[\/spoiler\]|$)/gi, '[Spoiler hidden]')
        .replace(/<br\s*\/?\s*>/gi, '\n').replace(/<\/p>/gi, '\n\n')
        .replace(/<[^>]*>/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/\*\*|__/g, '').trim().slice(0, 30000)
}

function dateLabel(date) {
    if (!date) return null
    if (typeof date === 'string') return date
    return [date.year, date.month ? `${date.month}`.padStart(2, '0') : null, date.day ? `${date.day}`.padStart(2, '0') : null].filter(Boolean).join('-') || null
}

function facts(values) {
    return values.filter(([, value]) => value !== null && value !== undefined && value !== '' && (!Array.isArray(value) || value.length))
        .map(([label, value]) => ({label, value: Array.isArray(value) ? value.join(', ') : `${value}`}))
}

function connection(person, kind = 'person') {
    return {id: `${person.id}`, name: person.name?.full ?? person.name?.userPreferred ?? person.name,
        image: person.image?.large ?? person.image?.medium ?? '', language: person.languageV2 ?? null,
        path: `/${kind}/anilist/${person.id}`}
}

function aniCredit(edge, kind, mature) {
    if (!edge?.node?.id || !['ANIME', 'MANGA'].includes(edge.node.type)) return null
    const media = normalizeSummary(edge.node, edge.node.type)
    if (!visible(media, mature)) return null
    return {key: `${edge.id ?? edge.node.id}-${edge.staffRole ?? edge.characterRole ?? ''}`, mediaType: edge.node.type,
        title: media.title.userPreferred, image: media.coverImage.large, year: edge.node.startDate?.year ?? null,
        path: `/${edge.node.type === 'MANGA' ? 'manga' : 'anime'}/${edge.node.id}`,
        role: kind === 'staff' ? edge.staffRole : edge.characterRole?.toLowerCase() ?? null,
        connections: kind === 'character' ? (edge.voiceActors ?? []).map(person => connection(person)) : (edge.characters ?? []).map(person => connection(person, 'character')),
    }
}

function aniGroup(label, data, kind, mature, page) {
    return {label, items: (data?.edges ?? []).map(edge => aniCredit(edge, kind, mature)).filter(Boolean),
        pageInfo: {page, hasNextPage: data?.pageInfo?.hasNextPage === true}}
}

async function anilistProfile(kind, id, {page = 1, mature = 'hide'} = {}) {
    id = numericId(id)
    page = profilePage(page)
    if (!['character', 'person'].includes(kind)) throw catalogError('Unsupported AniList profile.', 400)
    const mediaConnection = `pageInfo { hasNextPage } edges { id node { ${mediaFields} }`
    const query = kind === 'character' ? `query($id:Int!,$page:Int!){ Character(id:$id){ ${personFields}
        description(asHtml:false) gender age dateOfBirth { year month day } bloodType
        visibility:media(page:1,perPage:24){ nodes { isAdult genres } }
        media(page:$page,perPage:24,sort:POPULARITY_DESC){ ${mediaConnection} characterRole voiceActors { ${personFields} languageV2 } } }
    } }` : `query($id:Int!,$page:Int!){ Staff(id:$id){ ${personFields}
        description(asHtml:false) gender age dateOfBirth { year month day } dateOfDeath { year month day }
        languageV2 primaryOccupations yearsActive homeTown
        characterMedia(page:$page,perPage:24,sort:POPULARITY_DESC){ ${mediaConnection} characterRole characters { ${personFields} } } }
        staffMedia(page:$page,perPage:24,sort:POPULARITY_DESC){ ${mediaConnection} staffRole } }
    } }`
    const result = await cached(`anilist:${kind}:${id}:${page}`, () => anilistRequest({query, variables: {id, page}}))
    const data = result?.[kind === 'character' ? 'Character' : 'Staff']
    if (!data) throw catalogError('Profile not found.', 404)
    if (kind === 'character' && mature === 'hide') {
        const appearances = data.visibility?.nodes ?? []
        if (appearances.length && !appearances.some(item => item.isAdult === false && !(item.genres ?? []).includes('Hentai'))) {
            throw catalogError('Mature profiles are unavailable.', 403, 'MATURE_CONFIRMATION_REQUIRED')
        }
    }
    return {id: `${id}`, provider: 'ANILIST', kind, name: data.name.full, nativeName: data.name.native,
        aliases: data.name.alternative ?? [], image: data.image?.large ?? '', description: biography(data.description),
        facts: facts([['Born', dateLabel(data.dateOfBirth)], ['Died', dateLabel(data.dateOfDeath)], ['Age', data.age],
            ['Gender', data.gender], ['Language', data.languageV2], ['Occupations', data.primaryOccupations],
            ['Years active', data.yearsActive], ['Hometown', data.homeTown], ['Blood type', data.bloodType]]),
        links: [{name: 'AniList', url: `https://anilist.co/${kind === 'character' ? 'character' : 'staff'}/${id}`}],
        groups: kind === 'character' ? {appearances: aniGroup('Appearances', data.media, kind, mature, page)} : {
            voice: aniGroup('Voice roles', data.characterMedia, 'voice', mature, page),
            staff: aniGroup('Staff credits', data.staffMedia, 'staff', mature, page),
        },
    }
}

function tmdbImage(path) { return path?.startsWith('/') ? `https://image.tmdb.org/t/p/w500${path}` : '' }

function screenGroup(label, credits, mature, page, acting) {
    const items = credits.filter(item => ['movie', 'tv'].includes(item.media_type))
        .map(item => ({raw: item, summary: normalizeTmdbSummary(item, item.media_type === 'tv' ? 'TV' : 'MOVIE')}))
        .filter(({summary}) => visible(summary, mature))
        .sort((a, b) => (b.summary.releaseDate ?? '').localeCompare(a.summary.releaseDate ?? ''))
    const deduped = [...new Map(items.map(({raw, summary}) => [raw.credit_id ?? `${raw.media_type}:${raw.id}:${raw.job ?? raw.character}`, {
        key: raw.credit_id ?? `${raw.media_type}:${raw.id}:${raw.job ?? raw.character}`, mediaType: summary.mediaType,
        title: summary.title.userPreferred, image: summary.coverImage.large, year: summary.releaseDate?.slice(0, 4),
        path: `/${summary.mediaType === 'TV' ? 'tv' : 'movies'}/${raw.id}`, role: acting ? raw.character : raw.job,
        characterPath: acting && raw.credit_id ? `/character/tmdb/${raw.media_type}/${raw.id}/${raw.credit_id}` : null, connections: [],
    }])).values()]
    return {label, items: deduped.slice((page - 1) * pageSize, page * pageSize), pageInfo: {page, hasNextPage: deduped.length > page * pageSize}}
}

async function tmdbPerson(id, {page = 1, mature = 'hide'} = {}) {
    id = numericId(id)
    page = profilePage(page)
    const data = await cached(`tmdb:person:${id}`, () => tmdbRequest(`/person/${id}`, {append_to_response: 'combined_credits,external_ids'}))
    if (!data?.id) throw catalogError('Person not found.', 404)
    guardMatureDetail({requiresAgeGate: data.adult === true}, mature)
    const links = [{name: 'TMDB', url: `https://www.themoviedb.org/person/${id}`}]
    if (/^nm\d+$/.test(data.imdb_id ?? data.external_ids?.imdb_id ?? '')) links.push({name: 'IMDb', url: `https://www.imdb.com/name/${data.imdb_id ?? data.external_ids.imdb_id}/`})
    return {id: `${id}`, provider: 'TMDB', kind: 'person', name: data.name, aliases: data.also_known_as ?? [],
        image: tmdbImage(data.profile_path), description: biography(data.biography), links,
        facts: facts([['Born', data.birthday], ['Died', data.deathday], ['Birthplace', data.place_of_birth], ['Known for', data.known_for_department]]),
        groups: {acting: screenGroup('Acting roles', data.combined_credits?.cast ?? [], mature, page, true),
            crew: screenGroup('Crew credits', data.combined_credits?.crew ?? [], mature, page, false)},
    }
}

async function tmdbCharacter(mediaType, mediaId, creditId, {mature = 'hide'} = {}) {
    if (!['movie', 'tv'].includes(mediaType) || !/^[a-zA-Z0-9_-]{6,80}$/.test(creditId)) throw catalogError('Invalid character credit.', 400)
    mediaId = numericId(mediaId)
    // Reuse title detail gating and credit identity instead of inventing a global character ID.
    const media = await (mediaType === 'movie' ? movieDetail : tvDetail)(mediaId)
    guardMatureDetail(media, mature)
    let credit = media.characters.edges.find(edge => edge.creditId === creditId)
    if (!credit) {
        // Guest/episode roles may be absent from a show's regular cast list.
        const raw = await cached(`tmdb:credit:${creditId}`, () => tmdbRequest(`/credit/${creditId}`))
        if (raw.id !== creditId || raw.credit_type !== 'cast' || raw.media_type !== mediaType || raw.media?.id !== mediaId || !raw.person?.id) {
            throw catalogError('Character credit not found.', 404)
        }
        guardMatureDetail({requiresAgeGate: raw.media.adult === true}, mature)
        credit = {role: raw.media.character, node: {id: raw.person.id, name: {userPreferred: raw.person.name},
            image: {medium: tmdbImage(raw.person.profile_path)}, profilePath: `/person/tmdb/${raw.person.id}`}}
    }
    const person = credit.node
    const title = media.title.userPreferred
    return {id: creditId, provider: 'TMDB', kind: 'character', name: credit.role || 'Unnamed role', aliases: [],
        image: media.coverImage.large, description: `A credited role in ${title}.`,
        facts: facts([['Title', title], ['Portrayed by', person.name.userPreferred]]),
        links: [{name: 'TMDB', url: `https://www.themoviedb.org/${mediaType}/${mediaId}`}],
        groups: {appearances: {label: 'Appearances', items: [{key: creditId, path: `/${mediaType === 'movie' ? 'movies' : 'tv'}/${mediaId}`,
            title, image: media.coverImage.large, mediaType: media.mediaType, year: media.releaseDate?.slice(0, 4), role: credit.role,
            connections: [{id: `${person.id}`, name: person.name.userPreferred, image: person.image.medium, path: person.profilePath, language: null}],
        }], pageInfo: {page: 1, hasNextPage: false}}},
    }
}

module.exports = {anilistProfile, tmdbPerson, tmdbCharacter, numericId, profilePage, biography, catalogError}
