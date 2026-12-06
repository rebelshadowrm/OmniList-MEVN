const {catalogTitleLimit} = require('../utils/readingTitle')

const search = `query ($title: String!) {
    Page(page: 1, perPage: 5) {
        media(search: $title, type: MANGA) {
            id format countryOfOrigin
            title { english romaji native }
            synonyms
        }
    }
}`

function searchRequest(title) {
    return {url:'https://graphql.anilist.co/', body:{query:search, variables:{title}}}
}

function normalize(payload, now) {
    const media = payload?.data?.Page?.media
    if (!Array.isArray(media) || payload.errors?.length) throw new Error('Invalid AniList search response')
    const kinds = {KR:'MANHWA', CN:'MANHUA', TW:'MANHUA', HK:'MANHUA'}
    const candidates = media.slice(0, 5).flatMap(row => {
        const names = [row?.title?.english, row?.title?.romaji, row?.title?.native,
            ...(Array.isArray(row?.synonyms) ? row.synonyms.slice(0, 24) : [])]
            .filter(name => typeof name === 'string' && name.length <= catalogTitleLimit)
        const [title, ...aliases] = [...new Set(names.map(name => name.trim()).filter(Boolean))]
        if (!title || !Number.isSafeInteger(row.id) || row.id <= 0) return []
        const kind = row.format === 'NOVEL' ? 'BOOK' :
            ['MANGA', 'ONE_SHOT'].includes(row.format) ? kinds[row.countryOfOrigin] ?? 'MANGA' : null
        const externalId = String(row.id)
        const url = 'https://anilist.co/manga/' + externalId
        return [{provider:'ANILIST', externalId, title, aliases, kind, format:row.format,
            attribution:{name:'AniList', url}, retrievedAt:new Date(now).toISOString()}]
    })
    if (media.length && !candidates.length) throw new Error('AniList search did not contain valid records')
    return {provider:'ANILIST', state:candidates.length ? 'candidates' : 'unmatched', candidates}
}

module.exports = {searchRequest, normalize}
