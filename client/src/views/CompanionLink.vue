<template>
  <section class="companion-link">
    <h1 v-if="!initialized || !owner">{{ manageF95 ? 'F95 account' : 'Connect an OmniList app' }}</h1>
    <p v-if="!initialized" role="status">Checking your website session…</p>
    <template v-else-if="!owner">
      <p>{{ handoff ? 'Sign in to review the request from your app.' : 'Sign in to manage your connections.' }}</p>
      <LoginRegister :redirect-after-login="false" />
    </template>
    <template v-else-if="manageF95">
      <RouterLink to="/link">← Connected apps</RouterLink>
      <F95Connection :owner="owner" />
    </template>
    <template v-else-if="verification">
      <div class="consent panel">
        <h1>Allow {{ verification.name }} to connect?</h1>
        <p>This app can look up titles and read and update tracking and collections for <strong>{{ user.user.userName }}</strong>.</p>
        <p class="notice">Only allow this if you started sign-in in {{ verification.name }}.<template v-if="!handoff"> Check that your app shows <strong>{{ verification.code }}</strong>.</template></p>
        <p v-if="error" role="alert">{{ error }}</p>
        <div class="actions">
          <button class="primary" :disabled="busy" @click="decide('approve')">Allow connection</button>
          <button :disabled="busy" @click="decide('deny')">Deny connection</button>
        </div>
      </div>
    </template>
    <p v-else-if="handoff" role="status">Checking the connection request…</p>
    <template v-else>
      <div class="heading">
        <h1>Connected apps</h1>
        <button aria-label="Refresh connected apps" :disabled="busy || loading" @click="loadSessions()">
          <span aria-hidden="true">↻</span> Refresh
        </button>
      </div>
      <p v-if="message" role="status" class="notice">{{ message }}</p>
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-if="listError" role="alert">{{ listError }}</p>
      <div v-if="sessions?.length" class="panel">
        <ul aria-label="Connected apps">
          <li v-for="session in sessions" :key="session.id">
            <strong>{{ session.name }}</strong>
            <div class="dates">
              <span>Connected {{ new Date(session.connected_at).toLocaleString() }}</span>
              <span>Expires {{ new Date(session.expires_at).toLocaleDateString() }}</span>
            </div>
            <button :disabled="busy" :aria-label="'Disconnect ' + session.name" @click="disconnect(session)">Disconnect</button>
          </li>
        </ul>
      </div>
      <p v-else-if="!sessions && loading" role="status">Checking connected apps…</p>
      <p v-else-if="sessions" class="notice">No apps connected. Start sign-in from OmniList Desktop or Browser.</p>
      <details :open="manual" @toggle="manual = $event.target.open">
        <summary>Enter a code manually</summary>
        <form @submit.prevent="inspect(code)">
          <label for="companion-code">Code from your app</label>
          <input id="companion-code" v-model.trim="code" maxlength="16" autocomplete="off" autocapitalize="characters" required />
          <button :disabled="busy || !code">Review connection</button>
        </form>
      </details>
      <div class="related">
        <span>Game searches in Desktop</span>
        <RouterLink to="/link#f95-connection">Manage F95 account →</RouterLink>
      </div>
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
const initialized = ref(false)
const owner = computed(() => initialized.value && loggedIn.value ? user.value.user?._id : null)
const handoff = ref(''), code = ref(''), manual = ref(false), verification = ref(null)
const sessions = ref(null), loading = ref(false), busy = ref(false)
const message = ref(''), error = ref(''), listError = ref('')
let lifetime, refreshTimer, expected
let context = new AbortController()
let listRevision = 0
const errorMessages = {
  invalid_or_expired_code: 'This request expired or was already used. Start sign-in again in your app.',
  website_sign_in_required: 'Your website session has expired. Sign in again to continue.',
  account_changed: 'Your account changed. Reload this page and restart sign-in from the app.',
  linking_unavailable: 'Connecting apps is currently unavailable.',
  rate_limited: 'Too many attempts. Try again in a minute.',
}

async function request(path, method = 'GET', body) {
  const response = await fetch('/api/companion/link' + path, {method, credentials: 'same-origin', cache: 'no-store',
    signal: context.signal, ...(body && {headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})})
  if (response.status === 204) return response.headers.get('X-OmniList-Session')
  const data = await response.json()
  if (!response.ok) {
    const failure = new Error(errorMessages[data.error] ?? 'Could not complete the connection request.')
    failure.reason = data.error
    throw failure
  }
  return data
}
function reset() {
  context.abort()
  context = new AbortController()
  clearTimeout(lifetime)
  clearTimeout(refreshTimer)
  listRevision++
  expected = null
  sessions.value = verification.value = null
  loading.value = busy.value = manual.value = false
  code.value = handoff.value = error.value = listError.value = message.value = ''
}
async function action(work) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  const {signal} = context
  try { await work(signal) }
  catch (failure) {
    if (signal.aborted) return
    if (verification.value && failure.reason === 'invalid_or_expired_code') expire()
    else error.value = failure.message
  }
  finally { if (!signal.aborted) busy.value = false }
}

// Approval only authorizes the exchange. Wait for this exact app session to become active.
const delays = [2000, 4000, 6000, 8000, 10000, 15000]
async function loadSessions() {
  clearTimeout(refreshTimer)
  const revision = ++listRevision
  loading.value = true
  listError.value = ''
  try {
    const data = await request('/sessions')
    if (revision !== listRevision) return
    sessions.value = data.sessions
    if (expected && data.sessions.some(row => row.id === expected.id)) {
      message.value = 'Connection approved. ' + expected.name + ' is connected. You can close this tab.'
      expected = null
    }
  } catch (failure) {
    if (revision === listRevision) listError.value = 'Could not refresh connected apps. ' + failure.message
  } finally {
    if (revision === listRevision) {
      loading.value = false
      if (expected && expected.attempt < delays.length) {
        refreshTimer = setTimeout(loadSessions, delays[expected.attempt++])
      } else if (expected) {
        message.value = 'Connection approved. Return to ' + expected.name + ' to finish signing in, then refresh here.'
      }
    }
  }
}

function inspect(value) {
  const submitted = value.toUpperCase()
  return action(async signal => {
    try {
      const result = await request('/verification/inspect', 'POST', {user_code: submitted})
      if (signal.aborted) return
      verification.value = {...result, code: submitted}
      code.value = ''
      clearTimeout(refreshTimer)
      expected = null
      message.value = ''
      if (!handoff.value) lifetime = setTimeout(expire, 600_000)
    } catch (failure) {
      if (!signal.aborted && handoff.value) {
        clearTimeout(lifetime)
        handoff.value = ''
        void loadSessions()
      }
      throw failure
    }
  })
}
function expire() {
  reset()
  error.value = errorMessages.invalid_or_expired_code
  if (owner.value) void loadSessions()
}
function decide(decision) {
  return action(async signal => {
    const app = verification.value
    const id = await request('/verification/decision', 'POST', {
      user_code: app.code, client_id: app.client_id, decision, owner_id: owner.value,
    })
    if (signal.aborted) return
    clearTimeout(lifetime)
    verification.value = null
    handoff.value = ''
    manual.value = false
    if (decision === 'approve') {
      expected = id ? {id, name: app.name, attempt: 0} : null
      message.value = 'Connection approved. Return to ' + app.name + ' to finish signing in.'
    } else message.value = 'Connection denied.'
    void loadSessions()
  })
}
function disconnect(session) {
  return action(async signal => {
    await request('/sessions/' + session.id, 'DELETE')
    if (signal.aborted) return
    sessions.value = sessions.value.filter(row => row.id !== session.id)
    message.value = session.name + ' disconnected.'
    void loadSessions()
  })
}

onMounted(async () => { await initializeUser(); initialized.value = true })
watch(() => route.hash, hash => {
  if (route.name !== 'CompanionLink' || !/(?:^#|&)omnilist-code(?:=|&|$)/.test(hash)) return
  // Remove the code from browser history even if the link is malformed.
  void router.replace({path: route.path, query: route.query, hash: ''})
  reset()
  const match = /^#omnilist-code=([BCDFGHJKLMNPQRSTVWXYZ23456789]{5}-[BCDFGHJKLMNPQRSTVWXYZ23456789]{5})$/.exec(hash)
  if (!match) {
    error.value = errorMessages.invalid_or_expired_code
    if (owner.value) void loadSessions()
    return
  }
  handoff.value = match[1]
  lifetime = setTimeout(expire, 600_000)
  if (owner.value) void inspect(handoff.value)
}, {immediate: true})
watch([owner, manageF95], ([id, managing], [previous]) => {
  if ((previous && previous !== id) || managing) reset()
  if (!id || managing) return
  if (handoff.value) {
    if (!busy.value) void inspect(handoff.value)
  } else void loadSessions()
})
onBeforeUnmount(reset)
</script>

<style scoped>
.companion-link {
  box-sizing: border-box;
  width: min(100%, 48rem);
  margin: clamp(1rem, 5vh, 3rem) auto;
  padding-inline: 1rem;
  display: grid;
  gap: 1rem;
  align-content: start;
  color: var(--clr-text);
}
h1, p, ul { margin: 0; }
h1 { font-size: clamp(1.25rem, 4vw, 1.65rem); line-height: 1.25; }
.heading, .actions, .related, form { display: flex; flex-wrap: wrap; align-items: center; gap: .65rem; }
.heading, .related { justify-content: space-between; }
.panel { border: 1px solid var(--clr-border); border-radius: var(--radius-input); background: var(--clr-secondary-800-3); }
.consent { display: grid; gap: 1rem; max-width: 36rem; margin: auto; padding: clamp(1rem, 4vw, 1.75rem); line-height: 1.55; overflow-wrap: anywhere; }
ul { padding: 0; list-style: none; }
li { padding: 1rem; display: grid; grid-template-columns: minmax(10rem, 1fr) 1.55fr auto; align-items: center; gap: .4rem 1rem; }
li + li, .related { border-top: 1px solid var(--clr-border); }
.dates { display: grid; gap: .25rem; font-size: .85rem; font-variant-numeric: tabular-nums; }
.notice, .related, .dates { color: var(--clr-primary-200); }
.notice { font-size: .925rem; border-left: .2rem solid var(--clr-accent-400); padding-left: .85rem; }
.notice strong { white-space: nowrap; }
.related { padding-block: .875rem; font-size: .875rem; }
summary { cursor: pointer; width: fit-content; }
form { margin-top: .75rem; }
input, button { border: 1px solid var(--clr-border); padding: .45rem .75rem; border-radius: var(--radius-input); }
input { color: var(--clr-text); background: var(--clr-bg); max-width: 100%; width: 11rem; }
button { cursor: pointer; color: var(--clr-text); background: transparent; font-size: .9rem; }
button.primary, button:hover:enabled { background: var(--clr-btn-bg); color: var(--clr-btn); }
button:hover:enabled { border-color: var(--clr-accent-400); }
button:disabled { cursor: wait; opacity: .65; }
@media (max-width: 40rem) {
  li { grid-template-columns: 1fr auto; gap: .5rem; padding: .75rem; }
  li button { grid-column: 2; grid-row: 1; }
  .dates { grid-column: 1 / -1; }
}
</style>
