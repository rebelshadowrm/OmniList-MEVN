import {ref,watch,onScopeDispose} from 'vue'
import {axiosAuth as api} from '../../axiosInterceptor'

export function useF95Connection(ownerId) {
  const connection = ref(null), busy = ref(false), error = ref('')
  const confirming = ref(false), removed = ref(false)
  const path = '/api/companion/v1/f95-connection'
  let current
  async function update(disconnect) {
    const owner = ownerId.value
    const revision = connection.value?.revision
    current?.abort()
    const request = current = new AbortController()
    confirming.value = removed.value = false
    connection.value = null
    error.value = ''
    busy.value = Boolean(owner)
    if (!owner) return
    try {
      const config = {headers:{'X-OmniList-Owner':owner},signal:request.signal}
      const {data} = disconnect ? await api.delete(path,{...config,data:{revision}}) : await api.get(path,config)
      if (request.signal.aborted || ownerId.value !== owner) return
      if (data?.ownerId !== owner || !Number.isSafeInteger(data.revision)) throw new Error()
      connection.value = data
      removed.value = disconnect
    } catch (err) {
      if (!request.signal.aborted) error.value = err.response?.status === 409
        ? 'Your connection changed. Refresh to see the current F95 member.'
        : 'Could not check the F95 connection. Refresh to try again.'
    } finally {
      if (!request.signal.aborted) busy.value = false
    }
  }
  watch(ownerId,()=>update(false),{immediate:true})
  onScopeDispose(()=>current?.abort())
  return {connection,busy,error,confirming,removed,update}
}
