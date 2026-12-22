<template>
  <section class="account-backup" aria-labelledby="account-backup-title">
    <h2 id="account-backup-title">Library backup</h2>
    <p>Save your list, collections, exact reading links, play history, private game details, release evidence and update preferences.
      Keep this JSON private. Back up browser sessions, Desktop data and game saves separately.</p>
    <a v-if="owner && !busy" class="backup-download" href="/api/library-backup/download" download @click="download">Back up now</a>
    <details>
      <summary>Restore a library</summary>
      <p>Restore the whole library into an empty account or add selected new private pages to an existing one.
        Preview checks the file and shows what will be shared.
        Missing catalog identities stay private until matched. No provider requests are made.</p>
      <label>Backup JSON, up to 20 MB
        <input ref="picker" type="file" accept=".json,application/json" :disabled="busy" @change="choose">
      </label>
      <button type="button" :disabled="busy || !file || !owner" @click="preview">Preview restore</button>
      <div v-if="review" class="backup-counts">
        <p>Backup from {{ new Date(exportedAt).toLocaleString() }}</p>
        <p>{{ review.counts.items }} list entries · {{ review.counts.collections }} collections ·
          {{ review.counts.sources }} sources · {{ review.counts.observations }} reading observations ·
          {{ review.counts.history }} game events · {{ review.counts.discoveries }} discoveries ·
          {{ review.counts.readingLinks || 0 }} private reading links · {{ review.counts.gameFilters || 0 }} saved filters ·
          {{ review.counts.decisions || 0 }} personal decisions</p>
        <div v-if="review.state === 'conflict'" class="private-transfer">
          <p>This account already has records. Full restore is blocked to protect them.</p>
          <p v-if="review.needsBackup">Back up this account and resolve any export issues before adding pages.</p>
          <template v-if="review.additions">
            <h3>Add private pages to {{ user.userName || user.email }}</h3>
            <p>{{ review.additions.keys.length }} available · {{ review.additions.existing }} already present ·
              {{ review.additions.excluded }} other discoveries excluded</p>
            <p>Only new Plan to Play interests and private reading links can be added.
              Tracking, grades, history, installations, review decisions and settings stay separate.
              Keep both backups.</p>
            <template v-if="review.additions.keys.length">
              <label>Find a private page<input v-model.trim="search" type="search" :disabled="busy"></label>
              <div class="copy-actions">
                <button type="button" :disabled="busy || !visible.length" @click="chosen=visible.map(item=>item.key)">Select this page</button>
                <button type="button" :disabled="busy || !chosen.length" @click="chosen=[]">Clear selection</button>
                <button type="button" :disabled="busy || page<=1" @click="page--">Previous</button>
                <span>{{ page }} / {{ Math.max(1,Math.ceil(options.length/50)) }}</span>
                <button type="button" :disabled="busy || page*50>=options.length" @click="page++">Next</button>
              </div>
              <label v-for="item in visible" :key="item.key" class="copy-row">
                <input v-model="chosen" type="checkbox" :value="item.key" :disabled="busy">
                <span>{{ item.title }} · {{ item.source }}</span>
              </label>
              <p v-if="!visible.length">No matching private pages.</p>
              <label><input v-model="confirmed" type="checkbox" :disabled="busy || !chosen.length">
                I backed up this account and want to add these {{ chosen.length }} private pages.</label>
              <button type="button" :disabled="busy || !confirmed || !chosen.length" @click="copyPages">Copy selected pages</button>
            </template>
          </template>
        </div>
        <p v-else-if="review.state === 'already-restored'">Already restored to this account. No duplicates were added.</p>
        <template v-else-if="review.state === 'ready'">
          <p>{{ review.privateWorks }} works will be private placeholders.
            Up to {{ review.publicEntries }} list entries will be visible on your public profile.</p>
          <p v-if="review.unboundVersions">Version records without a matching catalog source will keep their values.
            Recheck the source for {{ review.unboundVersions }} version records after restore.</p>
          <label><input v-model="confirmed" type="checkbox" :disabled="busy"> Restore this backup to {{ user.userName }} with its saved visibility settings.</label>
          <button type="button" :disabled="!confirmed || busy" @click="restore">Restore library</button>
        </template>
      </div>
    </details>
    <p v-if="message" :role="error ? 'alert' : 'status'">{{ message }}</p>
  </section>
</template>

<script setup>
import {computed,onUnmounted,ref,shallowRef,watch} from 'vue'
import {axiosAuth} from '../../axiosInterceptor'
import useUser from '../../composables/user'

const emit=defineEmits(['restored'])
const root = '/api/library-backup'
const user = computed(()=>useUser().getUser().value.user ?? {})
const owner = computed(()=>user.value._id)
const picker = ref(null), file = shallowRef(null), review = shallowRef(null), confirmed = ref(false)
const documentData = shallowRef(null), message = ref(''), error = ref(false), busy = ref(false)
const exportedAt = computed(()=>documentData.value?.exportedAt ?? '')
const chosen=ref([]),search=ref(''),page=ref(1)
const options=computed(()=>{
  const library=documentData.value?.library
  const query=search.value.toLowerCase()
  return (review.value?.additions?.keys??[]).map(key=>{
    const i=Number(key.slice(1))
    if(key[0]==='g'){
      const row=library.discoveries[i]
      return {key,title:row.card?.edits?.title??row.card?.capture?.title??row.title,source:'F95 '+row.threadId}
    }
    const {entry}=library.readingLinks[i]
    return {key,title:entry.title,source:entry.url}
  }).filter(item=>(item.title+' '+item.source).toLowerCase().includes(query))
})
const visible=computed(()=>options.value.slice((page.value-1)*50,page.value*50))
watch(search,()=>{page.value=1})
watch([search,page],()=>{chosen.value=[]})
watch(chosen,()=>{confirmed.value=false})
let generation = 0

function clearPreview() {
  chosen.value=[]
  page.value=1
  search.value=''
  review.value = null
  documentData.value = null
  confirmed.value = false
  message.value = ''
  error.value = false
}
function clear() {
  generation++
  busy.value = false
  file.value = null
  if (picker.value) picker.value.value = ''
  clearPreview()
}
watch(owner,clear)
onUnmounted(clear)
function choose(event) {
  clearPreview()
  file.value = event.target.files?.[0] ?? null
}
async function activity(progress,run,fallback) {
  if (busy.value || !owner.value) return
  const sequence = ++generation, account = owner.value
  const active = ()=>sequence === generation && owner.value === account
  busy.value = true
  message.value = progress
  error.value = false
  try { await run(active,account) }
  catch (failure) {
    if (!active()) return
    error.value = true
    message.value = failure.response?.data?.message ?? fallback
  } finally {
    if (active()) busy.value = false
  }
}
function download() {
  // This only constrains the Website session. It carries no access token.
  const secure = location.protocol === 'https:' ? '; Secure' : ''
  document.cookie = 'omnilist_backup_owner=' + encodeURIComponent(owner.value) +
    '; Path=/api/library-backup/download; Max-Age=30; SameSite=Strict' + secure
  error.value = false
  message.value = 'Download requested. Check the saved file with Preview restore before relying on it.'
}
async function preview() {
  if (!file.value) return
  clearPreview()
  await activity('Checking the backup…',async (active,account)=>{
    if (file.value.size > 20_000_000) throw new Error()
    const backup = JSON.parse(await file.value.text())
    if (!active()) return
    const {data} = await axiosAuth.post(root + '/preview',{backup},{headers:{'X-OmniList-Owner':account}})
    if (!active()) return
    if (data.ownerId !== account || data.checksum !== backup.checksum) throw new Error()
    documentData.value = backup
    review.value = data
    message.value = 'Backup checked. Preview made no changes to your library.'
  },'Choose a valid OmniList backup under 20 MB and verify your sign-in.')
}
async function copyPages(){
  if(!confirmed.value||!chosen.value.length||review.value?.ownerId!==owner.value||review.value.state!=='conflict')return
  const keys=chosen.value.slice()
  const {checksum}=review.value
  await activity('Copying and verifying private pages…',async (active,account)=>{
    const scope={headers:{'X-OmniList-Owner':account}}
    const backup=documentData.value
    const {data}=await axiosAuth.post(root+'/copy-private',{backup,ownerId:account,checksum,keys,confirmed:true},scope)
    if(!active())return
    if(data.ownerId!==account||data.checksum!==checksum||!['copied','already-copied'].includes(data.state)||
        data.games+data.readingLinks!==keys.length)throw new Error()
    const {data:check}=await axiosAuth.get(root,scope)
    if(!active())return
    const games=new Set(check.library.discoveries.filter(d=>d.state==='watchlist').map(d=>d.threadId))
    const links=new Set((check.library.readingLinks??[]).map(r=>r.entry.url))
    for(const key of keys){
      const i=Number(key.slice(1))
      if(key[0]==='g'?!games.has(backup.library.discoveries[i].threadId):!links.has(backup.library.readingLinks[i].entry.url))throw new Error()
    }
    clearPreview()
    emit('restored')
    const added=[data.games&&data.games+' private interest'+(data.games===1?'':'s'),
      data.readingLinks&&data.readingLinks+' reading link'+(data.readingLinks===1?'':'s')].filter(Boolean)
    message.value='Verified '+added.join(' and ')+'. Preview again to add more.'
  },'Could not verify the copy. Preview again before retrying.')
}
async function restore() {
  if (!confirmed.value || review.value?.ownerId !== owner.value || review.value?.state !== 'ready') return
  await activity('Restoring and verifying your library…',async (active,account)=>{
    const {checksum} = review.value
    const scope = {headers:{'X-OmniList-Owner':account}}
    const {data} = await axiosAuth.post(root + '/restore',{backup:documentData.value,checksum,ownerId:account,confirmed:true},scope)
    if (!active()) return
    if (data.checksum !== checksum || data.ownerId !== account || !['restored','already-restored'].includes(data.state)) throw new Error()
    const {data:check} = await axiosAuth.get(root,scope)
    if (!active()) return
    if (Object.entries(review.value.counts).some(([key,count])=>key !== 'works' && (check.library[key]?.length ?? 0) !== count)) throw new Error()
    clear()
    emit('restored')
    message.value = 'Library restored. Record counts verified by downloading a fresh account snapshot.'
  },'Could not verify the restore. Preview the same file again to check whether it completed.')
}
</script>

<style scoped>
.account-backup { display: grid; gap: .75rem; padding-block: 1rem; border-block-end: 1px solid var(--clr-border); }
.account-backup :is(button, summary) { cursor: pointer; }
.account-backup :is(button,.backup-download) { justify-self: start; height: auto; padding: .65rem 1rem; color: var(--clr-btn); background: var(--clr-btn-bg); border-radius: var(--radius-sm); }
.account-backup button:disabled { opacity: .6; cursor: default; }
.account-backup details > *, .backup-counts > * { margin-block: .75rem; }
.account-backup label { display: block; }
.account-backup input[type=file] { display: block; margin-block-start: .5rem; width: 100%; }
.private-transfer { display: grid; gap: .7rem; }
.private-transfer .copy-row, .copy-actions { display: flex; align-items: center; gap: .6rem; }
.copy-actions { flex-wrap: wrap; }
.copy-row input { flex-shrink: 0; }
.account-backup, .account-backup * { box-sizing: border-box; min-width: 0; max-width: 100%; overflow-wrap: anywhere; white-space: normal; }
</style>
