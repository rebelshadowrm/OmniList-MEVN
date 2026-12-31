import axios from 'axios'
import type {
  AxiosError,
  AxiosInstance,
  AxiosResponse,
  InternalAxiosRequestConfig,
} from 'axios'
import TokenService from './services/TokenService'
import {pinia} from './stores/pinia'
import {useSessionStore} from './stores/sessionStore'

type RefreshResponse = {
  accessToken?: string | null
}
type AuthAxiosRequestConfig = InternalAxiosRequestConfig & {
  skipAuth?: boolean
  skipAuthRefresh?: boolean
}

export const axiosAuth: AxiosInstance = axios.create()
axiosAuth.defaults.withCredentials = true

axiosAuth.interceptors.request.use(
  (config: InternalAxiosRequestConfig): InternalAxiosRequestConfig => {
    const authConfig = config as AuthAxiosRequestConfig
    const token = TokenService.getAccessToken()

    if (!authConfig.skipAuth && token) {
      config.headers.set('Authorization', `Bearer ${token}`)
    }

    config.headers.set('Content-Type', 'application/json')
    return config
  },
  (error: AxiosError) => Promise.reject(error)
)

axiosAuth.interceptors.response.use(
  async (response: AxiosResponse) => {
    const {method,url}=response.config
    if (typeof window!=='undefined' && /^(post|patch|put|delete)$/i.test(method||'') &&
        /^\/api\/(?:media-list\/|library\/|work-tracking\/|catalog\/games\/import|list-transfer\/[^/]+\/apply|tracking\/)/.test(url||'')) {
      // Signal a change only. The companion must read its own authenticated data.
      window.dispatchEvent(new Event('omnilist-library-changed'))
    }
    return response
  },
  async (error: AxiosError) => {
    const authConfig = error?.config as AuthAxiosRequestConfig | undefined
    const body = error.response?.data as {code?: string} | undefined
    if (!authConfig || authConfig.skipAuthRefresh || error.response?.status !== 403 ||
        body?.code !== 'invalid_session') throw error

    const previous = authConfig.headers.get('Authorization')
    if (typeof previous !== 'string' || !previous.startsWith('Bearer ')) throw error
    const stale = previous.slice(7)
    const current = TokenService.getAccessToken()
    if (!current) throw error
    // A slower response may arrive after a sibling already renewed this session.
    const token = stale === current ? await refreshAccess(stale) : current
    if (token !== TokenService.getAccessToken() || !sameSession(stale, token)) throw error
    // Retry once through the normal interceptors so successful writes still
    // notify the companion, even when the first attempt hit an expired token.
    authConfig.skipAuth = true
    authConfig.headers.set('Authorization', 'Bearer ' + token)
    authConfig.skipAuthRefresh = true
    return axiosAuth.request(authConfig)
  }
)

// The server verifies credentials. Here we only reject replay across a logout
// or a switch of the shared browser cookie to a different account or session.
function sameSession(previous: string, next: string): boolean {
  const payload = (value: string) => JSON.parse(atob(value.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')))
  try {
    const a = payload(previous), b = payload(next)
    return !!a.user?._id && a.user._id === b.user?._id &&
      a.websiteSessionId === b.websiteSessionId && a.sessionVersion === b.sessionVersion
  } catch { return false }
}

let pending: {previous: string; promise: Promise<string>} | undefined

function refreshAccess(previous: string): Promise<string> {
  if (pending?.previous === previous) return pending.promise
  const promise = axios.post<RefreshResponse>('/api/refresh', undefined, {withCredentials: true, timeout: 15000})
    .then(({data}) => {
      const next = data?.accessToken
      if (!next || !sameSession(previous, next) || TokenService.getAccessToken() !== previous) {
        throw new Error('Session changed. Sign in again.')
      }
      TokenService.setAccessToken(next)
      return next
    }).catch((failure) => {
      // A network outage must not erase a still-recoverable session.
      if (TokenService.getAccessToken() === previous &&
          (!axios.isAxiosError(failure) || [401, 403].includes(failure.response?.status ?? 0))) {
        TokenService.clearTokens()
        useSessionStore(pinia).clearUser()
      }
      throw failure
    }).finally(() => {
      if (pending?.promise === promise) pending = undefined
    })
  pending = {previous, promise}
  return promise
}
