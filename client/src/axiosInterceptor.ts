import axios from 'axios'
import type {
  AxiosError,
  AxiosInstance,
  AxiosRequestConfig,
  AxiosResponse,
  InternalAxiosRequestConfig,
} from 'axios'
import TokenService from './services/TokenService'

type SubscriberCallback = (accessToken: string) => void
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
    if (authConfig?.skipAuthRefresh) {
      return Promise.reject(error)
    }

    if (error.response?.status === 403) {
      const retry = await resetTokenAndReattemptRequest(error)
      return retry
    }

    return Promise.reject(error)
  }
)

let isAlreadyFetchingAccessToken = false
let subscribers: SubscriberCallback[] = []

async function resetTokenAndReattemptRequest(error: AxiosError): Promise<AxiosResponse> {
  try {
    const originalConfig = error.config
    if (!originalConfig) {
      return Promise.reject(error)
    }

    const retryOriginalRequest = new Promise<AxiosResponse>((resolve, reject) => {
      addSubscriber((accessToken: string) => {
        originalConfig.headers.set('Authorization', `Bearer ${accessToken}`)
        axios(originalConfig as AxiosRequestConfig)
          .then(resolve)
          .catch(reject)
      })
    })

    if (!isAlreadyFetchingAccessToken) {
      isAlreadyFetchingAccessToken = true

      const response = await axios.post<RefreshResponse>(
        '/api/refresh',
        undefined,
        { withCredentials: true }
      )

      const newToken = response.data?.accessToken ?? null
      if (!newToken) {
        TokenService.clearTokens()
        isAlreadyFetchingAccessToken = false
        subscribers = []
        return Promise.reject(error)
      }

      TokenService.setAccessToken(newToken)
      isAlreadyFetchingAccessToken = false
      onAccessTokenFetched(newToken)
    }

    return retryOriginalRequest
  } catch (err) {
    TokenService.clearTokens()
    isAlreadyFetchingAccessToken = false
    subscribers = []
    return Promise.reject(err)
  }
}

function onAccessTokenFetched(accessToken: string): void {
  subscribers.forEach((callback) => callback(accessToken))
  subscribers = []
}

function addSubscriber(callback: SubscriberCallback): void {
  subscribers.push(callback)
}
