import {afterEach, beforeEach, expect, test, vi} from 'vitest'
import axios from 'axios'
import {axiosAuth} from '../../axiosInterceptor'
import TokenService from '../TokenService'

const token = (user, n) => 'fixture.' + btoa(JSON.stringify({user:{_id:user}, websiteSessionId:'session', iat:n})) + '.mock'
const expired = token('owner',1)
const fresh = token('owner',2)
const adapter = axiosAuth.defaults.adapter
const forbidden = (config,code='invalid_session') => ({response:{status:403,data:{code}},config})
const success = {data:{accessToken:fresh}}
const event = vi.fn()

beforeEach(()=>{
  TokenService.setAccessToken(expired)
  vi.stubGlobal('window',{dispatchEvent:event})
  axiosAuth.defaults.adapter = vi.fn(async config=>{
    if(config.headers.get('Authorization')!=='Bearer '+fresh) throw forbidden(config)
    return {status:200,data:{},config}
  })
})
afterEach(()=>{
  TokenService.clearTokens()
  axiosAuth.defaults.adapter = adapter
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  event.mockClear()
})

test('simultaneous expired list reads and saves renew together and notify on the successful write',async()=>{
  const refresh=vi.spyOn(axios,'post').mockResolvedValue(success)
  await Promise.all([axiosAuth.get('/api/profile/example'),axiosAuth.put('/api/work-tracking/example',{progress:3})])
  expect(refresh).toHaveBeenCalledOnce()
  expect(axiosAuth.defaults.adapter).toHaveBeenCalledTimes(4)
  expect(event).toHaveBeenCalledOnce()
  expect(event.mock.calls[0][0].type).toBe('omnilist-library-changed')
})

test('a failed refresh settles every waiting request without swallowing future retries',async()=>{
  const refresh=vi.spyOn(axios,'post').mockRejectedValueOnce(new axios.AxiosError('offline')).mockResolvedValueOnce(success)
  const result=await Promise.allSettled([axiosAuth.get('/first'),axiosAuth.get('/second')])
  expect(result.map(r=>r.status)).toEqual(['rejected','rejected'])
  expect(TokenService.getAccessToken()).toBe(expired)
  await axiosAuth.get('/third')
  expect(refresh).toHaveBeenCalledTimes(2)
})

test('a cookie for another account cannot receive a pending save',async()=>{
  vi.spyOn(axios,'post').mockResolvedValue({data:{accessToken:token('other',2)}})
  await expect(axiosAuth.put('/api/work-tracking/example',{})).rejects.toThrow('Session changed')
  expect(axiosAuth.defaults.adapter).toHaveBeenCalledOnce()
  expect(TokenService.getAccessToken()).toBeNull()
  expect(event).not.toHaveBeenCalled()
})

test('permission errors do not cause a token refresh or replay',async()=>{
  const refresh=vi.spyOn(axios,'post')
  axiosAuth.defaults.adapter=vi.fn(async config=>{throw forbidden(config,'forbidden')})
  await expect(axiosAuth.post('/api/admin/work-review',{})).rejects.toMatchObject({response:{status:403}})
  expect(refresh).not.toHaveBeenCalled()
  expect(TokenService.getAccessToken()).toBe(expired)
})
