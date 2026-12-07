<template>
  <section aria-labelledby="reading-review-heading">
    <h2 id="reading-review-heading">Reading review</h2>
    <label>
      Status
      <select v-model="state" :disabled="busy" @change="load()">
        <option value="pending">Pending</option>
        <option value="reviewed">Reviewed</option>
        <option value="linked">Linked</option>
        <option value="superseded">Superseded</option>
      </select>
    </label>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="!rows.length && !busy && !error">No entries in this queue.</p>
    <ul v-else>
      <li v-for="row in rows" :key="row.id">
        <button type="button" :disabled="busy" @click="open(row.id)">{{ row.title }}</button>
        {{ row.medium }}
      </li>
    </ul>
    <button v-if="next" type="button" :disabled="busy" @click="load(next)">More entries</button>

    <section v-if="selected" aria-labelledby="reading-review-title">
      <h3 id="reading-review-title">{{ selected.title }}</h3>
      <p>{{ selected.state }} · {{ selected.medium || 'Comic' }}</p>
      <p v-if="selected.aliases.length">Aliases · {{ selected.aliases.join(', ') }}</p>
      <p>Completed searches · {{ selected.providers.join(', ') }}</p>
      <p v-if="selected.canonicalId">
        <RouterLink :to="'/reading/' + selected.canonicalId">Open the linked catalog work</RouterLink>
      </p>
      <template v-if="selected.state === 'pending'">
        <button type="button" :disabled="busy" @click="decide('review')">Mark reviewed</button>
        <form @submit.prevent="decide('link')">
          <label>
            Existing catalog work ID
            <input v-model.trim="canonicalId" pattern="[a-fA-F0-9]{24}" maxlength="24" required :disabled="busy">
          </label>
          <button type="submit" :disabled="busy">Link existing work</button>
        </form>
      </template>
    </section>
  </section>
</template>

<script setup>
import {onMounted, ref} from 'vue'
import {axiosAuth} from '../../axiosInterceptor'

const endpoint = '/api/admin/reading-review'
const state = ref('pending')
const rows = ref([])
const next = ref(null)
const selected = ref(null)
const canonicalId = ref('')
const busy = ref(false)
const error = ref('')

async function request(operation) {
  busy.value = true
  error.value = ''
  try {
    await operation()
  } catch (failure) {
    error.value = failure.response?.data?.message ?? 'Unable to load or update reading review.'
  } finally {
    busy.value = false
  }
}

async function readPage(after) {
  const {data} = await axiosAuth.get(endpoint, {params:{state:state.value, after:after ?? undefined}})
  rows.value = after ? [...rows.value, ...data.rows] : data.rows
  next.value = data.next
}

function load(after) {
  return request(() => readPage(after))
}

function open(id) {
  return request(async () => {
    selected.value = (await axiosAuth.get(`${endpoint}/${id}`)).data
    canonicalId.value = ''
  })
}

function decide(action) {
  return request(async () => {
    selected.value = (await axiosAuth.post(`${endpoint}/${selected.value.id}`,
      {action, ...(action === 'link' && {canonicalId:canonicalId.value})})).data
    await readPage()
  })
}

onMounted(() => load())
</script>
