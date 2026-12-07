<template>
  <section id="localgen-import">
    <h3>Import a legacy LocalGen library</h3>
    <p>The file stays in your browser. Preview checks provider IDs against the OmniList catalog. Review the linked games before saving.</p>
    <form @submit.prevent="preview">
      <label>LocalGen export <input ref="picker" type="file" accept=".json,application/json" required :disabled="busy" @change="reset"></label>
      <button :disabled="busy">Preview LocalGen</button>
    </form>
    <p v-if="message" role="status">{{ message }}</p>
    <p v-if="error" role="alert">{{ error }}</p>
    <template v-if="rows.length">
      <p>{{ exactCount }} exact matches · {{ reviewCount }} for review · {{ duplicateCount }} repeated identities</p>
      <label><input v-model="seed" type="checkbox" :disabled="busy"> Use folder grades for new entries</label>
      <p v-if="seed">S 9.5, A 8.5, B 7.5, C 6.5, D 5. Existing ratings and play status are kept.</p>
      <p v-else>Existing entries are kept. Local installation and save fields are excluded.</p>
      <table>
        <thead><tr><th>Select</th><th>LocalGen title</th><th>Account match</th><th v-if="seed">Grade seed</th></tr></thead>
        <tbody>
          <tr v-for="row in pageRows" :key="row.key">
            <td><input v-model="selected" type="checkbox" :value="row.key" :aria-label="'Select ' + row.title"
              :disabled="busy || row.state !== 'exact'"></td>
            <td>{{ row.title }}</td>
            <td>
              <span>{{ labels[row.state] || 'Needs review' }}</span>
              <template v-if="row.reference"> · {{ row.reference.provider }} {{ row.reference.providerId }}</template>
              <template v-if="row.omniListId"> · <RouterLink :to="'/games/' + row.omniListId" target="_blank" rel="noopener">Review OmniList game</RouterLink></template>
            </td>
            <td v-if="seed">{{ row.seed ?? 'None' }}</td>
          </tr>
        </tbody>
      </table>
      <button :disabled="busy || page <= 1" @click="page--">Previous</button>
      <span> Page {{ page }} of {{ pageCount }} </span>
      <button :disabled="busy || page >= pageCount" @click="page++">Next</button>
      <p>{{ selected.length }} selected</p>
      <button :disabled="busy || !selected.length" @click="apply">Apply selected LocalGen entries</button>
    </template>
  </section>
</template>
<script setup>
import {computed, onBeforeUnmount, ref} from 'vue'
import {axiosAuth as api} from '../../axiosInterceptor'
import {LOCALGEN_LIMIT, localGenRows, localGenImportRow} from '../../utils/localGenImport.js'

const upload = new AbortController()
const picker = ref(null)
const rows = ref([])
const selected = ref([])
const busy = ref(false)
const seed = ref(false)
const error = ref('')
const message = ref('')
const page = ref(1)
const pageCount = computed(() => Math.max(1, Math.ceil(rows.value.length / 25)))
const pageRows = computed(() => rows.value.slice((page.value - 1) * 25, page.value * 25))
const exactCount = computed(() => rows.value.filter(row => row.state === 'exact').length)
const duplicateCount = computed(() => rows.value.filter(row => row.state === 'duplicate').length)
const reviewCount = computed(() => rows.value.filter(row => ['unmatched', 'unlinked', 'candidates', 'legacy-review'].includes(row.state)).length)
const labels = {exact: 'Exact catalog ID', duplicate: 'Repeated OmniList game', unmatched: 'Provider ID is not linked',
  unlinked: 'No supported provider ID', candidates: 'Conflicting catalog links', 'legacy-review': 'LocalGen flagged this match for review',
  saved: 'Added to account', skipped: 'Already in account'}
const batches = (values, size) => Array.from({length: Math.ceil(values.length / size)}, (_, index) => values.slice(index * size, (index + 1) * size))

onBeforeUnmount(() => upload.abort())

function reset() {
  rows.value = []
  selected.value = []
  page.value = 1
  error.value = message.value = ''
  seed.value = false
}

async function preview() {
  reset()
  const file = picker.value?.files[0]
  if (!file) return
  busy.value = true
  try {
    if (file.size > LOCALGEN_LIMIT) throw new Error('The LocalGen file exceeds 10 MB.')
    const localRows = localGenRows(await file.text())
    const resolved = new Map()
    for (const items of batches(localRows.filter(row => row.state === 'pending').map(row => row.reference), 25)) {
      const {data} = await api.post('/api/companion/catalog/resolve', {items}, {signal: upload.signal})
      for (const result of data.items) resolved.set(result.key, result)
    }
    const seen = new Map()
    rows.value = localRows.map(row => {
      if (row.state !== 'pending') return row
      const result = resolved.get(row.key)
      if (result?.state !== 'exact' || !/^[a-f0-9]{24}$/.test(result.omniListId)) {
        return {...row, state: result?.state === 'candidates' ? 'candidates' : 'unmatched'}
      }
      const resolvedRow = {...row, state: 'exact', omniListId: result.omniListId}
      const prior = seen.get(result.omniListId)
      if (prior) {
        if (prior.seed !== resolvedRow.seed) prior.seed = null
        resolvedRow.state = 'duplicate'
      } else seen.set(result.omniListId, resolvedRow)
      return resolvedRow
    })
  } catch (cause) { error.value = cause.response?.data?.message ?? cause.message }
  finally { busy.value = false }
}

async function apply() {
  busy.value = true
  error.value = ''
  let added = 0, kept = 0
  try {
    const chosen = rows.value.filter(row => row.state === 'exact' && selected.value.includes(row.key))
    for (const batch of batches(chosen, 100)) {
      const {data} = await api.post('/api/companion/v1/imports', {
        existing: 'skip', rows: batch.map(row => localGenImportRow(row, seed.value)),
      }, {signal: upload.signal, headers: {'Idempotency-Key': crypto.randomUUID()}})
      for (const result of data.results) {
        const row = batch[result.row]
        row.state = result.skipped ? 'skipped' : 'saved'
        if (result.skipped) kept++
        else added++
        selected.value = selected.value.filter(key => key !== row.key)
      }
    }
  } catch (cause) { error.value = cause.response?.data?.message ?? cause.message }
  finally { message.value = added + ' added · ' + kept + ' already tracked'; busy.value = false }
}
</script>
