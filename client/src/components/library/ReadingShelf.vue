<template>
  <div class="flow section-start">
    <div class="toolbar space">
      <h2>Reading places</h2>
      <div class="toolbar">
        <button @click="edit()" :disabled="busy">Save an exact link</button>
        <button class="secondary" @click="load" :disabled="busy">Refresh reading</button>
      </div>
    </div>
    <p v-if="notice" :role="error?'alert':'status'" class="notice">{{ notice }}</p>
    <form v-if="draft" @submit.prevent="save" class="panel flow">
      <h3>{{ draft.revision?'Edit private reading link':'Private reading link' }}</h3>
      <p>Save any reader you use. A different URL keeps a separate position. Leave last read blank if it is unknown.</p>
      <div class="fields">
        <label>Title<input required v-model.trim="draft.title" maxlength="240"></label>
        <label>Chapter<input v-model.trim="draft.chapter" maxlength="80"></label>
        <label>Author<input v-model.trim="draft.author" maxlength="160"></label>
      </div>
      <label>Exact page URL<input type="url" required v-model.trim="draft.url" maxlength="2048" placeholder="https://…"></label>
      <div class="fields">
        <label>Tags, comma separated<input v-model="draft.tags" maxlength="2080"></label>
        <label>Last read, local time<input type="datetime-local" step="1" v-model="draft.when"></label>
      </div>
      <label>Description<textarea rows="3" v-model.trim="draft.description" maxlength="3000"></textarea></label>
      <div class="toolbar">
        <button :disabled="busy" type="submit">Save reading link</button>
        <button type="button" class="secondary" :disabled="busy" @click="draft=null">Cancel</button>
      </div>
    </form>
    <div class="toolbar">
      <label class="stretch">Search reading<input type="search" v-model="query" placeholder="Title, URL, author or tag"></label>
      <label>Reading list
        <select v-model="view">
          <option value="all">All saved places</option><option value="reading">Currently reading</option>
          <option value="manual">Private links</option><option value="review">Needs review</option>
        </select>
      </label>
      <label>Sort reading
        <select v-model="sort">
          <option value="recent">Recently read</option><option value="oldest">Least recently read</option>
          <option value="chapter">Highest chapter</option><option value="title">Title</option>
        </select>
      </label>
    </div>
    <details class="panel">
      <summary>Chapter &amp; tags</summary>
      <div class="fields">
        <label>Minimum chapter
          <select v-model="minimum">
            <option value="">Any chapter</option>
            <option v-for="v in [10,50,100,200]" :key="v" :value="String(v)">{{ v }}+</option>
            <option value="custom">Custom</option>
          </select>
        </label>
        <label v-if="minimum==='custom'">Custom floor<input v-model.number="floor" type="number" min="0" step="any"></label>
        <label>Include tags<input v-model="tags" placeholder="wuxia"></label>
      </div>
    </details>
    <p class="muted">{{ matches.length }} places · Unknown reading times sort last. The chapter floor uses completed chapters or a private link with a recorded reading time.</p>
    <article class="panel flow" v-for="row in matches.slice((page-1)*20,page*20)" :key="row.id">
      <div class="toolbar space">
        <div>
          <p class="eyebrow">{{ row.privateLink?'Private link':row.status }} · {{ row.url?host(row.url):'Choose a saved page' }}</p>
          <h3>{{ row.title }} <span v-if="row.chapter"> · Chapter {{ row.chapter }}</span></h3>
          <p v-if="row.author">{{ row.author }}</p>
        </div>
        <a v-if="row.url" :href="row.url" target="_blank" rel="noopener noreferrer" class="button">Resume {{ row.chapter||'reading' }}</a>
      </div>
      <p v-if="row.description">{{ row.description }}</p>
      <div class="toolbar">
        <span class="chip" v-for="tag in row.tags" :key="tag">{{ tag }}</span>
        <span class="muted">Last read {{ row.readAt ? new Date(row.readAt).toLocaleString() : 'unknown' }}</span>
        <span v-if="row.completedChapter">Completed through {{ row.completedChapter }}</span>
      </div>
      <div class="toolbar space">
        <a v-if="row.url" class="muted" :href="row.url" target="_blank" rel="noopener noreferrer">{{ row.url }}</a>
        <button v-if="row.privateLink" class="secondary" :disabled="busy" @click="edit(row)">Edit link</button>
        <RouterLink v-if="row.mediaId" :to="'/works/'+row.mediaId">Work &amp; saved places</RouterLink>
      </div>
    </article>
    <p v-if="!matches.length&&!busy" class="panel">No matching places. Add a private link or change your filters.</p>
    <div v-if="pages>1" class="toolbar">
      <button :disabled="page<=1" @click="page--">Previous reading page</button>
      <span>Page {{ page }} of {{ pages }}</span>
      <button :disabled="page>=pages" @click="page++">Next reading page</button>
    </div>
  </div>
</template>
<script setup>
import {computed,onMounted,onUnmounted,ref,shallowRef,watch,nextTick} from 'vue'
import {privateLibrary} from '../../services/PrivateLibraryService'
import {words} from '../../utils/privateGames'
const props=defineProps({owner:{type:String,required:true}})
const controller=new AbortController(),api=privateLibrary(props.owner,controller.signal)
const rows=shallowRef([]),page=ref(1),busy=ref(false),error=ref(false),draft=ref(null),notice=ref('')
const query=ref(''),view=ref('all'),minimum=ref(''),floor=ref(0),tags=ref(''),sort=ref('recent')
const chapter=row=>/^\d+(\.\d+)?$/.test(row.chapter)?Number(row.chapter):-1
const readThrough=row=>row.privateLink&&row.readAt?chapter(row):chapter({chapter:row.completedChapter})
const host=url=>new URL(url).hostname
const matches=computed(()=>{
  const want=words(tags.value.toLowerCase()),n=minimum.value==='custom'?floor.value:Number(minimum.value)
  const text=query.value.toLowerCase().trim()
  return rows.value.filter(row=>{
    if(view.value==='reading'&&!['reading','repeating'].includes(row.status)||view.value==='manual'&&!row.privateLink||
        view.value==='review'&&(row.privateLink||row.resolution==='identified'))return false
    if(n>0&&readThrough(row)<n||want.some(t=>!row.tags.some(tag=>tag.toLowerCase()===t)))return false
    return [row.title,row.author,row.description,row.url,row.chapter,...row.tags,...(row.aliases||[])].join(' ').toLowerCase().includes(text)
  }).sort((a,b)=>{
    if(sort.value==='chapter')return chapter(b)-chapter(a)
    if(sort.value!=='title'){
      if(!a.readAt!==!b.readAt)return a.readAt?-1:1
      if(a.readAt&&a.readAt!==b.readAt)return (Date.parse(a.readAt)-Date.parse(b.readAt))*(sort.value==='oldest'?1:-1)
    }
    return a.title.localeCompare(b.title,undefined,{numeric:true})||a.id.localeCompare(b.id)
  })
})
const pages=computed(()=>Math.max(1,Math.ceil(matches.value.length/20)))
watch(matches,()=>{page.value=1})
onMounted(load)
onUnmounted(()=>controller.abort())
function localTime(value){
  if(!value)return ''
  const date=new Date(value)
  return new Date(+date-date.getTimezoneOffset()*60000).toISOString().slice(0,19)
}
async function edit(row={}){
  draft.value={...row,old:row.url,tags:(row.tags??[]).join(', '),when:localTime(row.readAt)}
  await nextTick()
  document.querySelector('.my-library form input')?.focus()
}
async function update(){
  const [links,tracked]=await Promise.all([api.links(),api.reading()])
  rows.value=[...links.map(r=>({...r,privateLink:true})),...tracked]
  return links
}
async function run(task){
  if(busy.value)return
  busy.value=true;error.value=false;notice.value='Checking saved places…'
  try{await task()}
  catch(e){
    if(controller.signal.aborted)return
    error.value=true
    notice.value=e.response?.data?.message||'Unable to verify reading places. Reload before retrying.'
  }finally{busy.value=false}
}
function load(){run(async()=>{await update();notice.value=''})}
function save(){
  run(async()=>{
    const d=draft.value,entry={title:d.title,url:d.url,tags:words(d.tags),baseRevision:d.old===d.url?d.revision:0}
    for(const key of ['chapter','author','description'])if(d[key])entry[key]=d[key]
    if(d.when)entry.readAt=d.readAt&&d.when===localTime(d.readAt)?d.readAt:new Date(d.when).toISOString()
    const {row}=await api.saveLink(entry)
    const links=await update()
    if(!links.some(r=>r.id===row.id&&r.url===entry.url&&row.revision===r.revision))throw Error()
    draft.value=null
    notice.value='Exact reading link saved and verified.'
  })
}
</script>
<style scoped>
article > * { margin-block: 0; }
</style>
