<template>
  <section class="flow">
    <details v-if="mode==='interest'" open class="panel">
      <summary>Save a private interest</summary>
      <form class="flow" @submit.prevent="create">
        <p>This adds a private Plan to Play record. It does not enroll a public game through Scan &amp; Sync.</p>
        <div class="fields">
          <label>F95 thread URL or ID<input v-model.trim="link" required placeholder="Thread ID or post link" maxlength="2048"></label>
          <label>Private title<input v-model.trim="title" maxlength="240" required></label>
        </div>
        <p v-if="link&&!id" role="alert">Enter a supported F95 thread address or numeric ID.</p>
        <p v-if="existing">This thread is already saved. <RouterLink :to="'/discovery/games/'+id">Open {{ existing.title }} to edit it</RouterLink></p>
        <div class="toolbar"><button type="submit" :disabled="busy||!id||!!existing">Save interest</button></div>
      </form>
    </details>
    <details v-if="mode==='evidence'" open class="panel">
      <summary>Preview a Desktop inventory</summary>
      <div class="flow">
        <p>Choose a path-free game evidence v1 export. Only selected thread IDs, versions, availability and check times are saved.
          This never sets a rating, starts a game or closes a tab.</p>
        <label>Evidence JSON<input type="file" accept=".json,application/json" :disabled="busy" @change="preview"></label>
        <p v-if="problem" role="alert">{{ problem }}</p>
        <template v-if="entries.length">
          <p>{{ entries.length }} distinct threads · {{ checked.length }} selected · {{ blocked }} conflicts held for review</p>
          <div class="toolbar">
            <button class="secondary" :disabled="busy" @click="select">Select this page</button>
            <button class="secondary" :disabled="busy" @click="checked=[]">Clear selection</button>
            <button :disabled="busy||!checked.length||checked.length>50" @click="apply">Save selected evidence ({{ checked.length }})</button>
          </div>
          <label v-for="entry of visible" :key="entry.change.externalId" class="check">
            <input v-model="checked" type="checkbox" :value="entry.change.externalId" :disabled="busy||entry.conflict">
            <span>{{ entry.title }} · F95 {{ entry.change.externalId }} · {{ evidenceText(entry.change.inventory) }}
              <strong v-if="entry.conflict"> · Conflicting ID. Review in Discovery.</strong>
            </span>
          </label>
          <div class="toolbar">
            <button class="secondary" :disabled="page<=1" @click="page--">Previous evidence</button>
            <span>Page {{ page }} of {{ Math.ceil(entries.length/50) }}</span>
            <button class="secondary" :disabled="page*50>=entries.length" @click="page++">Next evidence</button>
          </div>
          <p class="muted">Save up to 50 entries at a time. New IDs stay in review until you save an interest or link tracking.</p>
        </template>
      </div>
    </details>
  </section>
</template>
<script setup>
import {computed,ref,shallowRef} from 'vue'
import {previewEvidence,threadId} from '../../utils/privateGames'
const props=defineProps({mode:String,rows:Array,busy:Boolean})
const emit=defineEmits(['change'])
const entries=shallowRef([]),problem=ref(''),page=ref(1),checked=ref([])
const link=ref(''),title=ref(''),id=computed(()=>threadId(link.value))
const existing=computed(()=>props.rows.find(r=>r.externalId===id.value))
const visible=computed(()=>entries.value.slice((page.value-1)*50,page.value*50))
const blocked=computed(()=>entries.value.filter(r=>r.conflict).length)
let fileSequence=0
function create(){
  if(!id.value||existing.value||!title.value)return
  emit('change','save',[{externalId:id.value,baseRevision:0,edits:{title:title.value},
    ...(link.value!==id.value&&{links:[link.value]})}],()=>{link.value='';title.value=''})
}
async function preview(event){
  const file=event.target.files?.[0],seq=++fileSequence
  entries.value=[];checked.value=[];page.value=1;problem.value=''
  if(!file)return
  try{
    if(file.size>8000000)throw Error()
    const doc=JSON.parse((await file.text()).replace(/^\uFEFF/,''))
    if(fileSequence===seq)entries.value=previewEvidence(doc,props.rows)
  }catch{if(fileSequence===seq)problem.value='Choose a path-free OmniList game evidence v1 file under 8 MB with one record per thread.'}
}
function evidenceText({desktop,catalog}){
  return [desktop&&(desktop.installed?'Installed':desktop.saveOnly?'Saves only':'Not installed'),
    desktop?.version,catalog?.latestVersion&&'Latest '+catalog.latestVersion].filter(Boolean).join(' · ')
}
function select(){checked.value=visible.value.filter(r=>!r.conflict).map(r=>r.change.externalId)}
function apply(){
  const ids=new Set(checked.value)
  const selected=entries.value.filter(r=>ids.has(r.change.externalId)&&!r.conflict)
  emit('change','inventory',selected.map(r=>r.change),()=>{
    entries.value=entries.value.filter(r=>!ids.has(r.change.externalId))
    checked.value=[]
    page.value=Math.max(1,Math.min(page.value,Math.ceil(entries.value.length/50)))
  })
}
</script>
