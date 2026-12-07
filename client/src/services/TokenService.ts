class TokenService {
  static accessToken: string | null = null

  static canUseStorage(): boolean {
    return typeof window !== 'undefined' && typeof localStorage !== 'undefined'
  }

  static getAccessToken(): string | null {
    if (this.accessToken) {
      return this.accessToken
    }

    if (!this.canUseStorage()) {
      return null
    }

    this.accessToken = localStorage.getItem('access_token')
    return this.accessToken
  }

  static setAccessToken(accessToken: string | null): void {
    this.accessToken = accessToken ?? null
    if (this.canUseStorage()) {
      localStorage.removeItem('access_token')
      localStorage.removeItem('refresh_token')
    }
  }

  static clearTokens(): void {
    this.accessToken = null
    if (this.canUseStorage()) {
      localStorage.removeItem('access_token')
      localStorage.removeItem('refresh_token')
    }
  }
}

export default TokenService
