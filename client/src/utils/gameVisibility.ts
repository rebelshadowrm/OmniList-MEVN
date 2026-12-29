import { pinia } from '../stores/pinia'
import { useSessionStore } from '../stores/sessionStore'

export function includeAdultGames(): boolean {
  const session = useSessionStore(pinia)
  return session.isLoggedIn && session.userData.user?.showAdultGames === true
}

// A browse override applies to the current viewer and tab, never to another
// account, the public profile or other devices.
let override: {viewer: string | undefined; prior: boolean; enabled: boolean} | undefined
export function browseAdultGames(): boolean | undefined {
  const viewer = useSessionStore(pinia).userData.user?._id
  return override?.viewer === viewer && override?.prior === includeAdultGames() ? override?.enabled : undefined
}
export function setBrowseAdultGames(enabled?: boolean): void {
  const viewer = useSessionStore(pinia).userData.user?._id
  override = enabled === undefined ? undefined : {viewer, prior: includeAdultGames(), enabled}
}
