import useUser from '@omni/shared/composables/user'

export default defineNuxtRouteMiddleware(async () => {
  // Protected views render on the client and use the same session as the shared login form.
  if (import.meta.server) return
  const {initializeUser, getIsLoggedIn} = useUser()
  await initializeUser()
  if (!getIsLoggedIn().value) {
    return navigateTo('/login')
  }
})
