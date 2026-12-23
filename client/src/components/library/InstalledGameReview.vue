<template>
  <section aria-label="Find game details">
    <p>Use an exact ID to check the title before linking. Your rating, notes and play history stay on this entry.</p>
    <form @submit.prevent="check">
      <label>Provider
        <select v-model="provider" :disabled="working">
          <option>F95</option>
          <option>VNDB</option>
        </select>
      </label>
      <label>{{ provider === 'F95' ? 'Thread ID' : 'VNDB ID' }}
        <input v-model.trim="reference" :placeholder="provider === 'F95' ? '12345' : 'v12345'"
               :disabled="working" maxlength="17" required>
      </label>
      <button :disabled="working || !valid">Check ID</button>
    </form>
    <p v-if="notice" role="status">{{ notice }}</p>
    <template v-if="candidate">
      <p><a :href="page" target="_blank" rel="noopener noreferrer">{{ candidate.title }}</a>
        <span v-if="candidate.developer"> · {{ candidate.developer }}</span>
      </p>
      <button type="button" :disabled="working" @click="link">Link this game</button>
      <button type="button" :disabled="working" @click="clear">Cancel</button>
    </template>
  </section>
</template>

<script setup>
import {computed,onBeforeUnmount,ref,watch} from 'vue'
import {axiosAuth as api} from '../../axiosInterceptor'

const props = defineProps({row:{type:Object,required:true},disabled:Boolean})
const emit = defineEmits(['linked'])
const provider = ref('F95'), reference = ref(''), candidate = ref(null), notice = ref(''), busy = ref(false)
const life = new AbortController()
const working = computed(() => busy.value || props.disabled)
const valid = computed(() => (provider.value === 'F95' ? /^[1-9]\d{0,14}$/ : /^v?[1-9]\d{0,14}$/i).test(reference.value))
const externalId = computed(() => provider.value === 'F95' ? reference.value : 'v' + reference.value.replace(/^v/i,''))
const page = computed(() => provider.value === 'F95' ? 'https://f95zone.to/threads/' + externalId.value + '/' :
  'https://vndb.org/' + externalId.value)
function clear() { candidate.value = null; notice.value = '' }
watch([provider,reference],clear)
onBeforeUnmount(() => life.abort())
async function check() {
  if (!valid.value || working.value) return
  clear()
  busy.value = true
  try {
    const {data} = await api.post('/api/companion/catalog/resolve',{allowProviders:true,
      items:[{key:'game-page',provider:provider.value,providerId:externalId.value}]},{signal:life.signal})
    const item = data.items?.[0]
    if (item?.state === 'exact' && /^[a-f0-9]{24}$/.test(item.omniListId)) {
      const {data:game} = await api.get('/api/companion/v1/catalog/public/' + item.omniListId,{signal:life.signal})
      if (game.externalRefs?.some(ref => ref.provider === provider.value && ref.externalId === externalId.value)) candidate.value = game
    } else if (item?.state === 'provider' && item.lookup?.candidates?.length === 1 &&
        item.lookup.candidates[0].externalId === externalId.value) candidate.value = item.lookup.candidates[0]
    if (!candidate.value) notice.value = 'No single verified match. Check the ID or try again later.'
  } catch { notice.value = 'Could not check this ID. Your game is unchanged.' }
  finally { busy.value = false }
}
async function link() {
  if (!candidate.value || working.value) return
  busy.value = true
  const {id,revision} = props.row
  try {
    const {data} = await api.post('/api/companion/v1/imports',{savedWorkRevision:1,existing:'skip',rows:[{
      trackingId:id,baseRevision:revision,patch:{},media:{kind:'GAME',allowPrivatePlaceholder:true,
        externalRefs:[{domain:'GAME',provider:provider.value,externalId:externalId.value}]},
    }]},{signal:life.signal,headers:{'Idempotency-Key':crypto.randomUUID()}})
    const outcome = data.results?.[0]?.outcome
    if (outcome?.state !== 'linked' || outcome.saved.trackingId !== id) throw Error()
    emit('linked')
  } catch (error) {
    notice.value = error.response?.data?.code === 'personal_reconciliation_required'
      ? 'This game is already tracked. Both entries remain available for review.'
      : 'Could not verify the link. Refresh the library before retrying.'
  } finally { busy.value = false }
}
</script>

<style scoped>
form { display:flex; flex-wrap:wrap; align-items:center; gap:.75rem; margin-block: .75rem; }
</style>
