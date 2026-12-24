<template>
  <section class="account-library">
    <h1>My library</h1>
    <nav aria-label="Library actions">
      <RouterLink to="/settings#localgen-import">Import a LocalGen library</RouterLink>
      <RouterLink to="/link">Connect or disconnect apps</RouterLink>
      <button type="button" :disabled="busy" @click="load()">Refresh library</button>
    </nav>
    <p v-if="message" role="status">{{ message }}</p>
    <p v-if="error" role="alert">{{ error }}</p>
    <form v-if="ready && !focused" @submit.prevent="add">
      <label for="account-game-title">Add a game by title</label>
      <input id="account-game-title" v-model.trim="title" maxlength="200" required :disabled="busy">
      <button :disabled="busy">Create public game page</button>
      <small>Use the game’s published title. New pages are marked Details needed.</small>
    </form>
    <template v-if="ready && focused">
      <RouterLink to="/library">Show my full library</RouterLink>
      <RouterLink v-if="profileLink" :to="profileLink + '&medium=game&links=review'">Games needing details</RouterLink>
      <p v-if="!visibleRows.length" role="status">This entry is unavailable on the signed-in account.</p>
    </template>
    <label v-else-if="rows.length">Find a title <input v-model.trim="query" type="search"></label>
    <p v-if="ready && rows.length">
      {{ rows.length }} tracking entries across {{ titleCount }} catalog titles.
      Showing {{ visibleRows.length }} of {{ filteredRows.length }} {{ query ? 'matching entries' : 'entries' }}.
    </p>
    <p v-if="ready && !rows.length">Your library is empty.</p>
    <ul v-if="rows.length" class="account-tracking">
      <li v-for="row in visibleRows" :key="row.id">
        <h2>
          <RouterLink v-if="detailPath(row.value.media)" :to="detailPath(row.value.media)">{{ row.value.media.title }}</RouterLink>
          <RouterLink v-else-if="!focused && needsGameDetails(row)" :to="'/library#tracking-' + row.id">{{ row.value.media.title }}</RouterLink>
          <template v-else>{{ row.value.media.title }}</template>
        </h2>
        <template v-if="needsGameDetails(row)">
          <p>Details needed · Catalog information is incomplete.</p>
          <RouterLink v-if="!focused" :to="'/library#tracking-' + row.id">Check an F95 or VNDB match</RouterLink>
          <p v-if="row.value.installedVersion">Installed version {{ row.value.installedVersion.value }}</p>
          <InstalledGameReview v-if="focused" :key="row.id + '-' + row.revision" :row="row" :disabled="busy"
                               @linked="load" />
        </template>
        <small v-if="row.value.media.metadataSnapshot">Title source: {{ row.value.media.metadataSnapshot.attribution }}<template v-if="row.value.media.metadataSnapshot.revision"> · {{ row.value.media.metadataSnapshot.revision }}</template></small>
        <p>{{ row.value.media.kind }} · {{ row.value.status }} ·
          {{ row.value.rating > 0 ? row.value.rating + ' / 10' : 'Unrated' }} ·
          {{ row.value.progress == null ? 'Progress unknown' : row.value.progress + (row.value.progressUnit === 'percent' ? '%' : ' ' + row.value.progressUnit) }}</p>
        <p v-if="row.value.lastPlayedVersion">Played {{ row.value.lastPlayedVersion.value }}</p>
        <RouterLink v-if="row.value.legacy && profileLink" :to="profileLink">Edit on your profile</RouterLink>
        <button v-else type="button" :disabled="busy" @click="select(row)">Edit tracking</button>
        <form v-if="draft?.id === row.id" @submit.prevent="save" class="tracking-edit">
          <label>Status <select v-model="draft.status">
            <option v-for="status in statuses" :key="status" :value="status">{{ status }}</option>
          </select></label>
          <label>Rating out of 10 <input v-model="draft.rating" type="number" min="0" max="10" step="0.1"></label>
          <label>Progress <input v-model="draft.progress" type="number" min="0" :max="row.value.progressUnit === 'percent' ? 100 : 1000000000" step="any"></label>
          <button :disabled="busy">Save tracking</button>
          <button type="button" :disabled="busy" @click="draft = null">Cancel</button>
        </form>
      </li>
    </ul>
    <button v-if="visibleRows.length < filteredRows.length" type="button" @click="limit += 50">Show more games and titles</button>
  </section>
</template>

<script setup>
import {computed, onBeforeUnmount, onMounted, ref, watch} from 'vue'
import {useRoute, useRouter} from 'vue-router'
import {axiosAuth as api} from '../axiosInterceptor'
import useUser from '../composables/user'
import {accountMediaPath as detailPath} from '../utils/mediaLinks'
import InstalledGameReview from '../components/library/InstalledGameReview.vue'

const rows = ref([]), draft = ref(null), title = ref(''), query = ref(''), limit = ref(50)
const busy = ref(false), ready = ref(false), error = ref(''), message = ref('')
const life = new AbortController()
const {getUser, initializeUser} = useUser()
const router = useRouter()
const route = useRoute()
// Private and legacy titles can have no public catalog route. The fragment
// selects only a row already returned by this owner's authenticated sync.
const focused = computed(() => /^#tracking-([a-f0-9]{24})$/.exec(route.hash)?.[1])
const account = getUser()
const needsGameDetails = row => row.value.media.kind === 'GAME' &&
  row.value.media.workState === 'details-under-review'
const profileLink = computed(() => {
  const name = account.value.user?.userName
  return name ? '/profile/' + encodeURIComponent(name) + '?section=list' : null
})
const statuses = ['planning', 'watching', 'reading', 'playing', 'completed', 'paused', 'dropped', 'on-hold', 'repeating']
const filteredRows = computed(() => rows.value.filter(row => focused.value ? row.id === focused.value :
  row.value.media.title.toLowerCase().includes(query.value.toLowerCase())))
const visibleRows = computed(() => filteredRows.value.slice(0, limit.value))
const titleCount = computed(() => new Set(rows.value.map(row => row.value.media.id)).size)
const options = () => ({signal: life.signal, headers: {'Idempotency-Key': crypto.randomUUID()}})
watch(query, () => { limit.value = 50 })

async function sync() {
  const tracking = new Map()
  let after = 0
  do {
    const {data} = await api.get('/api/companion/v1/sync', {params: {after, limit: 200}, signal: life.signal})
    for (const change of data.changes) {
      if (change.type !== 'tracking') continue
      if (change.deleted) tracking.delete(change.id)
      else tracking.set(change.id, change)
    }
    if (!data.hasMore) break
    if (data.cursor <= after) throw new Error('The library returned an invalid sync cursor.')
    after = data.cursor
  } while (!life.signal.aborted)
  rows.value = [...tracking.values()].sort((a, b) => a.value.media.title.localeCompare(b.value.media.title))
  ready.value = true
}
async function action(task) {
  busy.value = true
  error.value = message.value = ''
  try { await task() } catch (problem) { error.value = problem.response?.data?.message ?? problem.message }
  finally { busy.value = false }
}
function load() { return action(sync) }
function select(row) {
  const {status, rating, progress} = row.value
  draft.value = {id: row.id, revision: row.revision, status, rating: rating ?? '', progress: progress ?? ''}
}
function save() {
  return action(async () => {
    const {id, revision, status, rating, progress} = draft.value
    await api.post('/api/companion/v1/mutations', {type: 'tracking', id, baseRevision: revision,
      patch: {status, rating: rating === '' ? null : Number(rating), progress: progress === '' ? null : Number(progress)}}, options())
    draft.value = null
    await sync()
    message.value = 'Tracking saved.'
  })
}
function add() {
  return action(async () => {
    const name = title.value
    // Use a single opaque key for retries of the same explicit action in this view.
    if (pendingAdd?.name !== name) pendingAdd = {name, key: 'website:' + crypto.randomUUID(), config: options()}
    await api.post('/api/companion/v1/imports', {savedWorkRevision: 1, existing: 'skip', rows: [{
      media: {kind: 'GAME', title: name, localKey: pendingAdd.key, allowPublicPlaceholder: true},
      baseRevision: 0, patch: {visibility:'public'},
    }]}, pendingAdd.config)
    pendingAdd = null
    title.value = ''
    await sync()
    message.value = 'Game added to your library.'
  })
}
let pendingAdd
onMounted(async () => {
  const user = await initializeUser()
  if (!user) {
    if (!life.signal.aborted) await router.replace('/login')
    return
  }
  if (!life.signal.aborted) await load()
})
onBeforeUnmount(() => life.abort())
</script>

<style scoped>
.account-library { max-width: 60rem; margin: auto; padding: 1rem; }
nav, form, .tracking-edit { display: flex; flex-wrap: wrap; align-items: center; gap: .75rem; margin-block: .75rem; }
.account-tracking { list-style: none; padding: 0; }
.account-tracking li { border-block-start: 1px solid var(--clr-border); padding: 1rem 0; }
</style>
