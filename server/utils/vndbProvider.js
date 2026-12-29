const {requestJson} = require('../providers/http')
const {GameError, sourceIdentity, safeImage, numberOrNull} = require('./gameInput')
const FIELDS = 'title,alttitle,titles.title,titles.latin,aliases,description,image.url,image.sexual,image.violence,rating,votecount,released,developers.name'
function normalizeVn(raw) {
    if (!raw || typeof raw.title !== 'string' || !/^v[1-9]\d*$/.test(raw.id)) throw new GameError('Invalid VNDB metadata', 502, 'schema_mismatch')
    return {
        ...sourceIdentity('VNDB', raw.id),
        metadata: {title: raw.title.slice(0, 500), aliases: [...new Set([
            raw.alttitle, ...(Array.isArray(raw.titles) ? raw.titles.flatMap(title => [title?.title, title?.latin]) : []),
            ...(Array.isArray(raw.aliases) ? raw.aliases : []),
        ].filter(title => typeof title === 'string').map(title => title.trim().slice(0, 500)))].filter(title => title && title !== raw.title).slice(0, 60),
        description: (raw.description ?? '').slice(0, 30000),
            image: raw.image?.sexual === 0 && raw.image?.violence === 0 ? safeImage(raw.image.url) : '',
            developer: (raw.developers ?? []).map(item => item.name).join(', '), releaseDate: raw.released ?? null,
            rating: {average: numberOrNull(raw.rating, 0, 100), count: numberOrNull(raw.votecount) ?? 0, scale: 100, source: 'VNDB'}},
        fetchedVia: 'vndb-kana', schemaVersion: 1,
    }
}
function createVndbProvider(request = requestJson) {
    const query = async body => {
        const data = await request('https://api.vndb.org/kana/vn', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({fields: FIELDS, ...body})})
        if (!Array.isArray(data?.results)) throw new GameError('Invalid VNDB response', 502, 'schema_mismatch')
        return {results: data.results.map(normalizeVn), more: typeof data.more === 'boolean' ? data.more : null}
    }
    // Age is release data, not the cover's sexuality score. Only surface
    // works with an official all-ages release and no known adult edition.
    const ageFilters = [
        ['release','=', ['and',['minage','=',0],['official','=',1]]],
        ['release','!=',['or',['minage','=',18],['has_ero','=',1]]],
    ]
    return {
        browse: (search, page, includeAdult) => {
            const filters = includeAdult ? [] : [...ageFilters]
            if (search) filters.push(['search','=',search])
            const filter = filters.length > 1 ? ['and',...filters] : filters[0] ?? ['votecount','>',0]
            return query({filters:filter,
                sort:search ? 'searchrank' : 'votecount',reverse:!search,results:20,page})
        },
        async publicDetail(id) {
            const data = await query({filters:['and',['id','=',sourceIdentity('VNDB',id).externalId],...ageFilters],results:1})
            if (!data.results[0]) throw new GameError('No all-ages listing available.',404,'not_found')
            return {...data.results[0], allAges:true}
        },
        search: (search, page = 1) => query({filters: ['search', '=', search], sort: 'searchrank', results: 20, page}),
        async detail(id) {
            const data = await query({filters: ['id', '=', sourceIdentity('VNDB', id).externalId], results: 1})
            if (!data.results[0]) throw new GameError('VNDB entry not found', 404, 'not_found')
            return data.results[0]
        },
    }
}
module.exports = {createVndbProvider, normalizeVn}
