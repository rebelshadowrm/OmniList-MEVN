const {catalogTitleLimit, publicText, titleKey} = require('../utils/readingTitle')

const search = `query ($title: String!) {
    Page(page: 1, perPage: 5) {
        pageInfo { hasNextPage }
        media(search: $title, type: MANGA) {
            id format countryOfOrigin
            title { english romaji native }
            synonyms
            description(asHtml: false)
            staff(page: 1, perPage: 20) {
                edges { role node { name { full native } } }
            }
        }
    }
}`

function searchRequest(title) {
    return {url:'https://graphql.anilist.co/', body:{query:search, variables:{title}}}
}

function normalize(payload, now) {
    const page = payload?.data?.Page
    const media = page?.media
    if (!Array.isArray(media) || payload.errors?.length) throw new Error('Invalid AniList search response')
    const kinds = {KR:'MANHWA', CN:'MANHUA', TW:'MANHUA', HK:'MANHUA'}
    const candidates = media.slice(0, 5).flatMap(row => {
        const names = new Map()
        const synonyms = Array.isArray(row?.synonyms) ? row.synonyms : []
        for (const value of [row?.title?.english, row?.title?.romaji, row?.title?.native, ...synonyms]) {
            try {
                const name = publicText(value, catalogTitleLimit)
                const key = titleKey(name)
                if (!names.has(key)) names.set(key, name)
            } catch { /* An unusable provider title is not identity evidence. */ }
        }
        const [title, ...aliases] = names.values()
        if (!title || !Number.isSafeInteger(row.id) || row.id <= 0) return []
        const kind = row.format === 'NOVEL' ? 'BOOK' :
            ['MANGA', 'ONE_SHOT'].includes(row.format) ? kinds[row.countryOfOrigin] ?? 'MANGA' : null
        const externalId = String(row.id)
        const url = 'https://anilist.co/manga/' + externalId
        const credits = new Map()
        const edges = Array.isArray(row.staff?.edges) ? row.staff.edges : []
        for (const edge of edges) {
            for (const value of [edge?.node?.name?.full, edge?.node?.name?.native]) {
                try {
                    const name = publicText(value, 120)
                    const role = publicText(edge?.role, 64)
                    const key = titleKey(name) + '|' + titleKey(role)
                    if (!credits.has(key)) credits.set(key, {name, role})
                } catch { /* An unusable provider credit is not identity evidence. */ }
            }
        }
        const description = row.description?.replace?.(/[\t\r\n]+/g, ' ')
        let synopsis
        try { synopsis = publicText(description, 4000) } catch { /* Optional field. */ }
        return [{provider:'ANILIST', externalId, title, aliases, creators:[...credits.values()], kind, format:row.format,
            ...(synopsis && {synopsis}), attribution:{name:'AniList', url}, retrievedAt:new Date(now).toISOString()}]
    })
    if (media.length && !candidates.length) throw new Error('AniList search did not contain valid records')
    const incomplete = page.pageInfo?.hasNextPage === true || (page.pageInfo?.hasNextPage !== false && media.length >= 5) ||
        candidates.length !== media.length
    return {provider:'ANILIST', state:incomplete ? 'incomplete' : candidates.length ? 'candidates' : 'unmatched', candidates}
}

module.exports = {searchRequest, normalize}
