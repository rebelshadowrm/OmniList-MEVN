import {axiosAuth} from '../axiosInterceptor'
const root = '/api/discovery'
export default function discoveryFor(ownerId,signal) {
  const request = async (method,path='',data) => {
    const response = await axiosAuth.request({method,url:root+path,data,signal,headers:{'X-OmniList-Owner':ownerId}})
    if (signal.aborted) throw new Error('Session changed.')
    return response.data
  }
  return {
    list: () => request('get'),
    preview: content => request('post','/preview',{content}),
    resume: id => request('get','/imports/'+encodeURIComponent(id)),
    apply: id => request('post','/imports/'+id+'/apply'),
    reconcile: (record,patch) => request('patch','/'+record._id,{revision:record.revision,...patch}),
    library: id => request('post','/'+id+'/library'),
    follow: (id,followed) => request('post','/'+id+'/follow',{followed}),
    check: id => request('post','/'+id+'/check'),
  }
}
