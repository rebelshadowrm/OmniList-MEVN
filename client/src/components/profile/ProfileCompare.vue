<template>
  <p v-if="loading" role="status">Comparing public lists…</p>
  <p v-else-if="failed" role="alert">Couldn’t compare these profiles. <button type="button" @click="load">Try again</button></p>
  <ComparisonReport v-else-if="report" :username="username" :report="report"/>
</template>

<script setup>
import {ref, shallowRef, watch} from 'vue'
import {axiosAuth} from '../../axiosInterceptor'
import useUser from '../../composables/user'
import {includeAdultGames} from '../../utils/gameVisibility'
import ComparisonReport from './ComparisonReport.vue'

const props = defineProps({username:{type:String, required:true}})
const user = useUser().getUser()
const report = shallowRef(null)
const loading = ref(true)
const failed = ref(false)
const retry = ref(0)
function load() { retry.value++ }

watch([() => props.username, () => user.value.user?._id, includeAdultGames, retry], async ([name,owner,adult], _, cleanup) => {
  const abort = new AbortController()
  cleanup(() => abort.abort())
  loading.value = true
  failed.value = false
  report.value = null
  try {
    const response = await axiosAuth.get('/api/profile/' + encodeURIComponent(name) + '/compare', {
      signal:abort.signal, params:{includeAdult:adult}, headers:{'X-OmniList-Owner':owner},
    })
    if (!abort.signal.aborted) report.value = response.data
  } catch {
    if (!abort.signal.aborted) failed.value = true
  } finally {
    if (!abort.signal.aborted) loading.value = false
  }
}, {immediate:true})
</script>
