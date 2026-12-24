<template>
  <section class="companion-link">
    <h1>{{ manageF95 ? 'Manage F95 on OmniList' : 'Connect an OmniList app' }}</h1>
    <p v-if="!initialized" role="status">Checking your website session…</p>
    <template v-else-if="!loggedIn">
      <p v-if="manageF95">Sign in to OmniList to manage the F95 member saved on your account.</p>
      <p v-else>{{ handoffCode ? 'Sign in to review the connection from your app.' : 'Sign in on this page or create an account to connect your app.' }}</p>
      <LoginRegister :redirect-after-login="false" />
    </template>
    <template v-else-if="manageF95">
      <p>Signed in as <strong>{{ user.user?.userName }}</strong>.</p>
      <F95Connection :owner="user.user?._id" />
    </template>
    <template v-else>
      <p>Signed in as <strong>{{ user.user?.userName }}</strong>.</p>
      <p v-if="message" role="status">{{ message }}</p>
      <p v-if="error" role="alert">{{ error }}</p>
      <button v-if="approved" :disabled="busy" @click="startAnother">Connect another app</button>
      <form v-else-if="!verification" @submit.prevent="inspect">
        <p v-if="handoffCode && code === handoffCode">Your app supplied the code. Review the connection to continue.</p>
        <label for="companion-code">Code shown in your app</label>
        <input id="companion-code" v-model.trim="code" maxlength="16" autocomplete="off" autocapitalize="characters" required />
        <button :disabled="busy">Review connection</button>
      </form>
      <div v-else class="consent">
        <h2>Allow {{ verification.name }} to connect?</h2>
        <p>Confirm that your app is showing this same code <strong>{{ verifiedCode }}</strong>. Use a code from an app you opened yourself.</p>
        <p>The app can look up catalog entries and read or sync tracking and collections for this account.</p>
        <div class="actions">
          <button :disabled="busy" @click="decide('approve')">Allow connection</button>
          <button :disabled="busy" @click="decide('deny')">Deny connection</button>
        </div>
      </div>
      <h2>Connected apps</h2>
      <p v-if="sessions && !sessions.length">No apps connected.</p>
      <ul v-if="sessions?.length">
        <li v-for="session in sessions" :key="session.id">
          <span>{{ session.name }} · expires {{ new Date(session.expires_at).toLocaleDateString() }}</span>
          <button :disabled="busy" @click="disconnect(session)">Disconnect {{ session.name }}</button>
        </li>
      </ul>
      <button :disabled="busy" @click="action(loadSessions)">Refresh connected apps</button>
      <F95Connection v-if="!verification && !handoffCode" :owner="user.user?._id" />
    </template>
  </section>
</template>

<script setup>
import {computed, onBeforeUnmount, onMounted, ref, watch} from 'vue'
import {useRoute, useRouter} from 'vue-router'
import LoginRegister from './LoginRegister.vue'
import useUser from '../composables/user'
import F95Connection from '../components/settings/F95Connection.vue'

const {initializeUser, getIsLoggedIn, getUser} = useUser()
const route = useRoute(), router = useRouter()
const manageF95 = computed(() => route.hash === '#f95-connection')
const loggedIn = getIsLoggedIn(), user = getUser()
const initialized = ref(false), busy = ref(false), code = ref(''), verifiedCode = ref(''), verification = ref(null)
const sessions = ref(null), message = ref(''), error = ref('')
const handoffCode = ref(''), approved = ref(false)
let handoffTimer
const errorMessages = {
  invalid_or_expired_code: 'That code is invalid, expired, or already used. Get a new code in your app.',
  website_sign_in_required: 'Your website session has expired. Sign in again to continue.',
  linking_unavailable: 'Connecting apps is unavailable on this website instance.',
  rate_limited: 'Too many attempts. Try again in a minute.',
}

async function request(path, method = 'GET', body) {
  const response = await fetch('/api/companion/link' + path, {method, credentials: 'same-origin', cache: 'no-store',
    ...(body && {headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})})
  if (response.status === 204) return
  const data = await response.json()
  if (!response.ok) throw new Error(errorMessages[data.error] ?? 'Could not complete the connection request.')
  return data
}
async function action(work) {
  busy.value = true; error.value = ''; message.value = ''
  try { await work() } catch (failure) { error.value = failure.message } finally { busy.value = false }
}
async function loadSessions() { sessions.value = (await request('/sessions')).sessions }
function clearHandoff() {
  clearTimeout(handoffTimer)
  if (!handoffCode.value) return
  if (code.value === handoffCode.value) code.value = ''
  if (verifiedCode.value === handoffCode.value) {
    verifiedCode.value = ''
    verification.value = null
  }
  handoffCode.value = ''
}
function startAnother() {
  approved.value = false
  message.value = ''
  error.value = ''
}
function inspect() {
  return action(async () => {
    const submittedCode = code.value.toUpperCase()
    const handedOff = submittedCode === handoffCode.value
    try {
      const result = await request('/verification/inspect', 'POST', {user_code: submittedCode})
      if (handedOff && handoffCode.value !== submittedCode) return
      verifiedCode.value = submittedCode
      verification.value = result
    } catch (failure) {
      if (handedOff) clearHandoff()
      throw failure
    }
  })
}
function decide(decision) {
  return action(async () => {
    await request('/verification/decision', 'POST', {user_code: verifiedCode.value, client_id: verification.value.client_id, decision})
    clearHandoff()
    code.value = ''; verifiedCode.value = ''; verification.value = null
    approved.value = decision === 'approve'
    message.value = approved.value ? 'Connection approved. Return to your app to finish signing in.' : 'Connection denied.'
  })
}
function disconnect(session) {
  return action(async () => {
    await request('/sessions/' + session.id, 'DELETE')
    await loadSessions()
    message.value = `${session.name} disconnected.`
  })
}
onMounted(async () => { await initializeUser(); initialized.value = true })
watch(() => route.hash, hash => {
  if (route.name !== 'CompanionLink' || !/(?:^#|&)omnilist-code(?:=|&|$)/.test(hash)) return
  // Replace the router's history entry too, so Back does not restore the code.
  void router.replace({path: route.path, query: route.query, hash: ''})
  const match = /^#omnilist-code=([BCDFGHJKLMNPQRSTVWXYZ23456789]{5}-[BCDFGHJKLMNPQRSTVWXYZ23456789]{5})$/.exec(hash)
  if (!match || busy.value) return
  clearHandoff()
  startAnother()
  verifiedCode.value = ''; verification.value = null
  code.value = handoffCode.value = match[1]
  handoffTimer = setTimeout(clearHandoff, 600_000)
}, {immediate: true})
onBeforeUnmount(clearHandoff)
watch([initialized, loggedIn, manageF95], ([ready, signedIn, managing]) => {
  if (ready && signedIn && !managing) action(loadSessions)
  else sessions.value = null
})
</script>

<style scoped>
.companion-link { width: min(100%, 44rem); margin-inline: auto; padding: 1.5rem; display: grid; gap: 1rem; }
form, .consent, li, .actions { display: flex; flex-wrap: wrap; align-items: center; gap: .75rem; }
.consent { display: grid; }
input { color: var(--clr-text); background: var(--clr-bg); border: 1px solid var(--clr-border); padding: .5rem; }
button { color: var(--clr-btn); background: var(--clr-btn-bg); border-radius: var(--radius-input); padding: .5rem .75rem; justify-self: start; }
li + li { margin-top: .5rem; }
</style>
