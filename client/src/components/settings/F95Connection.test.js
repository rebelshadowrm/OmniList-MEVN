import {expect,test,vi} from 'vitest'
import {effectScope,nextTick,ref} from 'vue'
import {useF95Connection} from './useF95Connection'
import {axiosAuth} from '../../axiosInterceptor'

vi.mock('../../axiosInterceptor',()=>({axiosAuth:{get:vi.fn(),delete:vi.fn()}}))

test('private F95 controls discard a previous account response and confirm the observed revision before unlinking',async()=>{
  const owner=ref('first')
  let resolveFirst
  axiosAuth.get.mockImplementationOnce(()=>new Promise(resolve=>resolveFirst=resolve))
    .mockResolvedValueOnce({data:{ownerId:'second',memberId:'9542',revision:7,checkedAt:new Date().toISOString()}})
  axiosAuth.delete.mockResolvedValueOnce({data:{ownerId:'second',memberId:null,revision:8}})
  const scope = effectScope()
  const {connection,removed,update}=scope.run(()=>useF95Connection(owner))
  try {
    owner.value='second'
    await nextTick()
    resolveFirst({data:{ownerId:'first',memberId:'61110',revision:1}})
    await vi.waitFor(()=>expect(connection.value?.memberId).toBe('9542'))
    expect(axiosAuth.delete).not.toHaveBeenCalled()
    await update(true)
    expect(removed.value).toBe(true)
    expect(axiosAuth.delete).toHaveBeenCalledWith('/api/companion/v1/f95-connection',
      expect.objectContaining({headers:{'X-OmniList-Owner':'second'},data:{revision:7}}))
    expect(connection.value.memberId).toBeNull()
  } finally { scope.stop() }
})
