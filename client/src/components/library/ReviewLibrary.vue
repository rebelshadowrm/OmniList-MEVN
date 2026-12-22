<template>
  <section class="flow section-start" aria-label="Personal review">
    <h2>Review saved sources</h2>
    <p>Open a private review file to compare suggestions on this device. Only records you approve or defer are sent to your account.</p>
    <div class="panel flow">
      <div class="fields">
        <label>Private review JSON<input type="file" accept=".json,application/json" :disabled="busy" @change="open"></label>
        <label>Review set
          <select v-model="scope" :disabled="busy">
            <option value="saved">Saved decisions ({{ saved.length }})</option>
            <option v-if="incoming.length" value="incoming">Selected file ({{ incoming.length }})</option>
          </select>
        </label>
      </div>
      <div class="toolbar">
        <label class="stretch">Find a title, credit, ID or URL<input type="search" v-model="query"></label>
        <label>Review status
          <select v-model="view">
            <option value="all">All entries</option><option value="new">New decisions</option>
            <option value="suggested">Ready for approval</option><option value="individual">Check individually</option>
            <option value="deferred">Deferred</option><option value="approved">Approved</option>
          </select>
        </label>
      </div>
    </div>
    <p v-if="notice" class="notice" :role="error?'alert':'status'">{{ notice }}</p>
    <p v-if="!ready&&!busy"><button @click="load">Reload decisions</button></p>
    <template v-if="ready">
      <p class="muted">{{ filtered.length }} shown · {{ readyCount }} ready for approval · {{ priorCount }} saved decisions recognized</p>
      <div class="toolbar" v-if="visible.length">
        <label class="check"><input type="checkbox" v-model="checked"> Select this page’s suggestions</label>
        <button type="button" :disabled="busy||!selection.length" @click="confirmGroup=true">Review {{ selection.length }} selected</button>
        <button class="secondary" :disabled="busy||!selection.length" @click="save(selection,'defer')">Defer selected</button>
      </div>
      <div v-if="confirmGroup && selection.length" class="panel flow">
        <h3>Approve private links</h3>
        <p>Games become private interests. Reading pages keep the exact URL and your personal edition choice. No installation,
          play activity, public listing or permission to close a tab is created.</p>
        <div v-for="item in selection" class="toolbar" :key="item.record.key">
          <strong>{{ item.record.title }}</strong>
          <a :href="linkFor(item.suggestion)" target="_blank" rel="noreferrer noopener">{{ label(item.suggestion) }}</a>
          <span>{{ item.suggestion.evidence.map(k=>reasons[k]).join(' · ') }}</span>
        </div>
        <div class="toolbar">
          <button :disabled="busy" @click="save(selection,'approve')">Confirm {{ selection.length }} private links</button>
          <button class="secondary" @click="confirmGroup=false">Cancel</button>
        </div>
      </div>
      <article v-for="item of visible" :key="item.record.key" class="flow panel">
        <div class="toolbar space">
          <div>
            <p class="eyebrow">{{ sources[item.record.source] }} · {{ new Date(item.record.capturedAt).toLocaleDateString() }}</p>
            <h3>{{ item.record.title }}</h3>
            <p v-if="item.record.credit">{{ item.record.credit }}</p>
          </div>
          <label class="check" v-if="item.suggestion">
            <input type="checkbox" :value="item.record.key" v-model="selected" :disabled="busy"> Ready for approval
          </label>
          <strong v-else>{{ stateLabel(item) }}</strong>
        </div>
        <p v-if="item.record.aliases?.length">{{ item.record.aliases.join(' · ') }}</p>
        <div class="toolbar">
          <a v-if="sourceLink(item.record)" :href="sourceLink(item.record)" rel="noopener noreferrer" target="_blank">{{ sourceLink(item.record) }}</a>
          <span v-if="item.record.chapter">Chapter {{ item.record.chapter }}</span>
          <span v-if="item.record.version">Recorded version {{ item.record.version }}</span>
          <span v-if="item.record.copies">{{ item.record.copies }} possible copies in the snapshot</span>
        </div>
        <p v-if="item.mismatch" role="alert">This source key has different saved details. Open Saved decisions to review the original.</p>
        <div v-if="item.previous?.state==='approved'" class="toolbar">
          <a :href="linkFor(item.previous.target)" target="_blank" rel="noreferrer noopener">{{ label(item.previous.target) }}</a>
          <RouterLink :to="item.previous.target.provider==='F95'?'/discovery/games/'+item.previous.target.externalId:'/discovery/reading'">Open in my library</RouterLink>
        </div>
        <template v-else-if="!item.mismatch">
          <p v-if="!item.record.candidates.length">No corroborated candidate. You can supply an ID or defer this entry.</p>
          <section v-for="candidate of item.record.candidates" :key="linkFor(candidate)" class="choice">
            <div>
              <strong>{{ candidate.title }}</strong>
              <p>{{ [candidate.credit,candidate.publisher,candidate.version].filter(Boolean).join(' · ') }}</p>
              <p class="muted">{{ candidate.evidence.map(k=>reasons[k]).join(' · ') }}</p>
              <a :href="linkFor(candidate)" target="_blank" rel="noreferrer noopener">{{ label(candidate) }}</a>
            </div>
            <button class="secondary" :disabled="busy" @click="choose(item,candidate)">Choose this ID</button>
          </section>
          <div class="toolbar">
            <button v-if="item.record.source!=='archive'" class="secondary" :disabled="busy" @click="choose(item)">Enter a URL or ID</button>
            <button v-if="!item.previous" :disabled="busy" class="secondary" @click="save([item],'defer')">Defer</button>
          </div>
          <form v-if="editing===item.record.key" class="panel flow" @submit.prevent="save([item],'approve',target)">
            <div class="toolbar">
              <label v-if="item.record.source==='reading'">Catalog for numeric ID
                <select v-model="provider">
                  <option v-for="name of ['MANGABAKA','KITSU','MANGAUPDATES','ANILIST']" :key="name">{{ name }}</option>
                </select>
              </label>
              <label class="stretch">Source URL or numeric ID<input v-model.trim="address" maxlength="2048" required :readonly="item.record.source==='archive'"></label>
            </div>
            <p v-if="target">Save {{ item.record.title }} privately with <a :href="linkFor(target)" target="_blank" rel="noopener noreferrer">{{ label(target) }}</a>?</p>
            <p v-else>Use a numeric source ID or a supported catalog URL containing the ID.</p>
            <div class="toolbar">
              <button type="submit" :disabled="busy||!target">Confirm private link</button>
              <button type="button" class="secondary" @click="editing=''">Cancel</button>
            </div>
          </form>
        </template>
      </article>
      <p v-if="!visible.length" class="panel">No matching entries. Open a review file or change the status filter.</p>
      <div class="toolbar" v-if="pages>1">
        <button class="secondary" :disabled="page===1" @click="page--">Previous reviews</button>
        <span>Page {{ page }} of {{ pages }}</span>
        <button class="secondary" :disabled="page===pages" @click="page++">Next reviews</button>
      </div>
    </template>
  </section>
</template>
<script setup>
import {computed,onMounted,onUnmounted,ref,shallowRef,watch} from 'vue'
import {parseReviewFile,sourceLink,readTarget,linkFor,suggested,reasons,sources} from '../../../../shared/companion/v1/private-review.mjs'
import {privateLibrary} from '../../services/PrivateLibraryService'

const props=defineProps({owner:{type:String,required:true}})
const controller=new AbortController(),api=privateLibrary(props.owner,controller.signal)
const incoming=shallowRef([]),saved=shallowRef([]),scope=ref('saved'),view=ref('all'),query=ref(''),page=ref(1)
const notice=ref(''),error=ref(false),busy=ref(false),ready=ref(false),selected=ref([]),confirmGroup=ref(false)
const editing=ref(''),provider=ref('F95'),address=ref('')
const target=computed(()=>readTarget(address.value,provider.value))
const label=t=>t.provider+' · '+t.externalId
const stateLabel=item=>item.mismatch?'Needs review':item.previous?.state==='approved'?'Approved':item.previous?'Deferred':'Check individually'
const options=computed(()=>{
  const known=new Map(saved.value.map(r=>[r.record.key,r]))
  return (scope.value==='incoming'?incoming.value:saved.value.map(r=>r.record)).map(record=>{
    const previous=known.get(record.key)
    const mismatch=previous&&['source','url','threadId','title'].some(k=>previous.record[k]!==record[k])
    const suggestion=previous?null:suggested(record)
    return {record,previous,mismatch,suggestion}
  })
})
const filtered=computed(()=>options.value.filter(({record:r,previous,suggestion})=>{
  if(view.value==='new'&&previous||view.value==='suggested'&&!suggestion||view.value==='individual'&&(previous||suggestion)||
     ['approved','deferred'].includes(view.value)&&previous?.state!==view.value)return false
  return [r.title,r.url,r.threadId,r.credit,...(r.aliases??[]),...(r.candidates??[]).flatMap(c=>[c.title,c.credit,c.externalId,c.publisher,linkFor(c)]),
    previous?.target?.externalId,linkFor(previous?.target)].join(' ').toLowerCase().includes(query.value.toLowerCase().trim())
}))
const readyCount=computed(()=>options.value.filter(i=>i.suggestion).length)
const priorCount=computed(()=>options.value.filter(i=>i.previous&&!i.mismatch).length)
const visible=computed(()=>filtered.value.slice((page.value-1)*20,page.value*20))
const pages=computed(()=>Math.max(1,Math.ceil(filtered.value.length/20)))
const eligible=computed(()=>visible.value.filter(i=>i.suggestion))
const selection=computed(()=>eligible.value.filter(i=>selected.value.includes(i.record.key)))
const checked=computed({get:()=>!!eligible.value.length&&selection.value.length===eligible.value.length,
  set:value=>{selected.value=value?eligible.value.map(i=>i.record.key):[]}})
function clear(){selected.value=[];editing.value='';confirmGroup.value=false}
watch([query,scope,view],()=>{clear();page.value=1})
watch(selected,()=>{confirmGroup.value=false})
watch(page,clear)
watch(pages,n=>{page.value=Math.min(n,page.value)})
onMounted(load)
onUnmounted(()=>controller.abort())
async function load(){
  busy.value=true; error.value=false
  try{saved.value=await api.decisions();ready.value=true;notice.value=''}
  catch{notice.value='Could not check this account’s saved decisions.';error.value=true}
  finally{busy.value=false}
}
async function open(event){
  const file=event.target.files?.[0]
  if(!file)return
  busy.value=true;error.value=false;clear()
  try{
    if(file.size>8000000)throw Error()
    const data=parseReviewFile(JSON.parse((await file.text()).replace(/^\uFEFF/,'')))
    incoming.value=data
    scope.value='incoming';view.value='all';query.value='';page.value=1
    notice.value=data.length+' entries ready to preview. Nothing has been saved.'
  }catch{
    error.value=true;incoming.value=[];scope.value='saved'
    notice.value='Choose an OmniList private review v1 JSON under 8 MB. No entries were imported.'
  }finally{busy.value=false;event.target.value=''}
}
function choose(item,option){
  clear()
  provider.value=option?.provider??(item.record.source==='reading'?'MANGABAKA':'F95')
  address.value=option?.externalId??''
  editing.value=item.record.key
}
async function save(items,action,manual){
  if(busy.value||!items.length)return
  busy.value=true;error.value=false
  try{
    const changes=items.map(item=>{
      const t=manual??item.suggestion
      return {record:item.record,baseRevision:item.previous?.revision??0,
        ...(action==='approve'&&{target:{provider:t.provider,externalId:t.externalId}})}
    })
    const receipt=await api.review(action,changes)
    const verified=await api.decisions()
    const byKey=new Map(verified.map(row=>[row.record.key,row]))
    if(receipt.rows.length!==changes.length||receipt.rows.some(row=>{
      const stored=byKey.get(row.record.key)
      return stored?.revision!==row.revision||stored.state!==row.state||linkFor(stored.target)!==linkFor(row.target)
    }))throw Error()
    saved.value=verified
    clear()
    const subject=action==='approve'?'private link':'decision'
    const result=action==='approve'?'saved':'deferred'
    notice.value=items.length+' '+subject+(items.length===1?'':'s')+' '+result+' and verified.'
  }catch(failure){
    error.value=true
    notice.value=failure.response?.data?.message??'Could not verify these choices. Reload to check before trying again.'
  }finally{busy.value=false}
}
</script>
<style scoped>
article > * { margin-block: 0; }
.choice { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: .8rem; padding-top: .8rem; border-top: 1px solid var(--clr-border); }
.choice > div { flex: 1 1 18rem; }
</style>
