<template>
  <section aria-labelledby="work-review-title">
    <h2 id="work-review-title">Saved work review</h2>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="!rows.length && !busy && !error">No saved works need review.</p>
    <ul v-else>
      <li v-for="work in rows" :key="work.id">
        <button type="button" :disabled="busy" @click="open(work.id)">{{ work.title }}</button> {{ work.kind }}
      </li>
    </ul>
    <button v-if="next" type="button" :disabled="busy" @click="load(next)">More works</button>

    <section v-if="work">
      <h3>{{ work.title }}</h3>
      <RouterLink :to="'/works/' + (work.mergedInto || work.id)">Open work page</RouterLink>
      <p v-if="work.mergedInto" role="status">Merged</p>
      <p v-else-if="work.workState === 'identified'" role="status">Details saved</p>
      <template v-else>
        <p v-if="work.aliases.length">Aliases {{ work.aliases.map(alias => alias.title).join(', ') }}</p>
        <form @submit.prevent="enrich">
          <label>Synopsis <textarea v-model.trim="synopsis" maxlength="4000" required :disabled="busy"></textarea></label>
          <button type="submit" :disabled="busy">Save details</button>
        </form>
        <form @submit.prevent="merge">
          <label>Existing work ID <input v-model.trim="targetId" required pattern="[a-fA-F0-9]{24}" maxlength="24" :disabled="busy"></label>
          <label><input v-model="compatibleProgress" type="checkbox" required :disabled="busy"> These editions use compatible progress numbering.</label>
          <button type="submit" :disabled="busy">Merge into existing work</button>
        </form>
      </template>
    </section>
  </section>
</template>

<script setup>
import {onMounted,ref} from 'vue'
import {axiosAuth} from '../../axiosInterceptor'

const endpoint = '/api/admin/work-review'
const rows = ref([]), next = ref(null), work = ref(null)
const synopsis = ref(''), targetId = ref(''), compatibleProgress = ref(false)
const busy = ref(false), error = ref('')

async function request(operation) {
  error.value = ''
  busy.value = true
  try { await operation() }
  catch (failure) { error.value = failure.response?.data?.message ?? 'Unable to open or update this review.' }
  finally { busy.value = false }
}

async function readPage(after) {
  const {data} = await axiosAuth.get(endpoint, {params:{after}})
  rows.value = after ? [...rows.value, ...data.rows] : data.rows
  next.value = data.next
}

const load = after => request(() => readPage(after))
const open = id => request(async () => {
  work.value = (await axiosAuth.get(endpoint + '/' + id)).data
  synopsis.value = work.value.snapshot.description ?? work.value.publication?.editionDetails?.description ?? ''
  targetId.value = ''
  compatibleProgress.value = false
})
const decide = async patch => {
  work.value = (await axiosAuth.post(endpoint + '/' + work.value.id, {baseRevision:work.value.revision,...patch})).data
  await readPage()
}
const enrich = () => request(() => decide({action:'enrich',synopsis:synopsis.value}))
const merge = () => request(async () => {
  const target = (await axiosAuth.get(endpoint + '/' + targetId.value)).data
  await decide({action:'merge',targetId:target.id,targetRevision:target.revision,compatibleProgress:compatibleProgress.value})
})

onMounted(() => load())
</script>
