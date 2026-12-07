import {axiosAuth} from '../axiosInterceptor'
const root = '/api/discovery'
export default {
  async list() { return (await axiosAuth.get(root)).data },
  async preview(content) { return (await axiosAuth.post(`${root}/preview`, {content})).data },
  async resume(id) { return (await axiosAuth.get(`${root}/imports/${id}`)).data },
  async apply(id) { return (await axiosAuth.post(`${root}/imports/${id}/apply`)).data },
  async reconcile(record, patch) { return (await axiosAuth.patch(`${root}/${record._id}`, {revision: record.revision, ...patch})).data },
  async library(id) { return (await axiosAuth.post(`${root}/${id}/library`)).data },
  async follow(id, followed) { return (await axiosAuth.post(`${root}/${id}/follow`, {followed})).data },
  async check(id) { return (await axiosAuth.post(`${root}/${id}/check`)).data },
}
