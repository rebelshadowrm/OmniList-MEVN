import {axiosAuth as axios} from '../axiosInterceptor'

import {includeAdultGames, browseAdultGames} from '../utils/gameVisibility'

const root = '/api/catalog/games'
export const errorMessage = error => error?.response?.data?.message ?? error?.message ?? 'Request failed'
export default {
  async search(params) { return (await axios.get(`${root}/search`, {params: {...params, paginated: true}})).data },
  async discoverGames(source, params) {
    const provider = source === 'STEAM' ? 'steam' : source === 'IGDB' ? 'igdb' : 'vndb'
    return (await axios.get('/api/catalog/sources/'+provider+'/search', {params:{browse:true,...params}})).data
  },
  async discover(search, page = 1) { return (await axios.get('/api/catalog/sources/vndb/search', {params: {search, page}})).data },
  async import(source, externalId, title) {
    const allAges = ['STEAM','IGDB','VNDB'].includes(source) && !(browseAdultGames() ?? includeAdultGames())
    return (await axios.post(`${root}/import`, {source, externalId, title, allAges})).data },
  async create(media, requestKey) {
    const {data} = await axios.post('/api/companion/v1/mutations', {type: 'identity', baseRevision: 0, media}, {headers: {'Idempotency-Key': requestKey}})
    return data.results[0]
  },
  async detail(id) {
    return (await axios.get(`${root}/${encodeURIComponent(id)}`, {params: {includeAdult: browseAdultGames() ?? includeAdultGames()}})).data
  },
  async state(id) { return (await axios.get(`/api/library/games/${id}`)).data },
  async save(id, data) { return (await axios.put(`/api/library/games/${id}`, data)).data },
  async remove(id) { await axios.delete(`/api/library/games/${id}`) },
  async favorite(id, favorite) { return (await axios.put(`/api/library/games/${id}/favorite`, {favorite})).data },
  async favoriteState(id) { return (await axios.get(`/api/library/games/${id}/favorite`)).data },
  async link(id, data, admin) { return (await axios.post(`${root}/${id}/${admin ? 'sources' : 'source-suggestions'}`, data)).data },
  async suggestions(id) { return (await axios.get(`${root}/${id}/source-suggestions`)).data },
  async classify(id, data) { return (await axios.patch(`${root}/${id}`, data)).data },
  async refresh(id) { return (await axios.post(`${root}/${id}/refresh`)).data },
}
