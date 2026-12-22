<template>
  <div class="flow section-start">
    <div v-if="notice" class="notice" :role="error?'alert':'status'">
      {{ notice }}
      <button v-if="error" class="secondary" :disabled="busy" @click="load">Reload games</button>
    </div>
    <template v-if="ready&&thread">
      <GamePage v-if="current" :key="current.row.id+'-'+current.row.revision" :game="current" :busy="busy" :lookup="lookup"
                @change="change" @enrich="checkOne" />
      <div v-else class="flow">
        <p>This account has no private page for this ID.</p>
        <RouterLink to="/discovery/games">Back to my games</RouterLink>
      </div>
    </template>
    <template v-else-if="ready">
      <div class="toolbar space">
        <h2>Private games</h2>
        <div class="toolbar">
          <button type="button" :aria-expanded="mode==='interest'" @click="toggle('interest')">Add interest</button>
          <button type="button" class="secondary" :aria-expanded="mode==='evidence'" @click="toggle('evidence')">Desktop inventory</button>
          <button type="button" class="secondary" :disabled="busy" @click="load">Refresh list</button>
        </div>
      </div>
      <GameIntake v-if="mode" :key="mode" :mode="mode" :rows="rows" :busy="busy" @change="change"/>
      <GameFilters :filter="filter" :presets="presets.filters" :busy="busy" @change="saveFilter"/>
      <div v-if="queued.length" class="panel flow">
        <p>{{ queued.length }} {{ queued.length===1?'game':'games' }} waiting for details.
          <span v-if="lookup">Checking sends selected thread IDs to {{ lookup }}, one game at a time. No checks run in the background.</span>
          <span v-else>F95 lookups are off. This queue stays saved until you resume it with a provider enabled.</span>
        </p>
        <div class="toolbar">
          <button v-if="checking" type="button" @click="pause=true">Pause after this game</button>
          <template v-else>
            <button type="button" :disabled="busy||!lookup" @click="runQueue">Check next {{ Math.min(5,queued.length) }}</button>
            <button class="secondary" :disabled="busy" @click="change('unqueue',queued.slice(0,50).map(target))">Clear up to 50 queued games</button>
          </template>
        </div>
      </div>
      <div class="toolbar space">
        <div class="toolbar">
          <strong role="status">{{ results.length }} of {{ rows.length }} threads</strong>
          <button class="secondary" @click="filter.collection='missing'">{{ missing }} missing details</button>
        </div>
        <label class="size">Rows per page
          <select v-model.number="size"><option v-for="n of [1,10,25,50]" :key="n" :value="n">{{ n }}</option></select>
        </label>
      </div>
      <div v-if="visible.length" class="toolbar">
        <label class="check"><input type="checkbox" v-model="allSelected"> Select page</label>
        <template v-if="selected.length">
          <span>{{ selected.length }} selected</span>
          <button :disabled="busy||!canQueue.length" @click="change('queue',canQueue.map(target))">Queue missing details ({{ canQueue.length }})</button>
          <button class="secondary" :disabled="busy" @click="review('deferred')">Defer selected</button>
          <button class="secondary" :disabled="busy||choices.some(r=>r.conflict)" @click="confirmReview=true">Review selected IDs</button>
        </template>
      </div>
      <div v-if="confirmReview&&selected.length" class="panel flow">
        <h3>Confirm your personal review</h3>
        <p>These decisions keep the thread IDs in your private library. They do not combine catalog works or change tracking.</p>
        <div v-for="row in choices" :key="row.id" class="toolbar">
          <a :href="row.returnUrl" target="_blank" rel="noreferrer noopener">F95 {{ row.externalId }}</a>
          <span>{{ row.title }} · {{ row.details.developer || 'Unknown developer' }} · {{ row.details.version || 'Version unknown' }}</span>
        </div>
        <div class="toolbar">
          <button :disabled="busy||choices.some(r=>r.conflict)" @click="review('accepted')">Approve these IDs</button>
          <button class="secondary" @click="confirmReview=false">Cancel</button>
        </div>
      </div>
      <div class="list" aria-label="My game list">
        <article v-for="game in visible" :key="game.row.id" class="row">
          <label class="check">
            <input type="checkbox" :value="game.row.externalId" v-model="selected" :aria-label="'Select F95 '+game.row.externalId">
          </label>
          <div class="primary">
            <p class="eyebrow">F95 {{ game.row.externalId }} · {{ game.row.details.developer || 'Unknown developer' }}</p>
            <h3><RouterLink :to="'/discovery/games/'+game.row.externalId">{{ game.title }}</RouterLink></h3>
            <p v-if="game.row.details.description" class="excerpt">{{ game.row.details.description }}</p>
            <div class="toolbar tags">
              <span class="chip" v-for="tag in game.tags.slice(0,6)" :key="tag">{{ tag }}</span>
              <span v-if="game.tags.length>6">+{{ game.tags.length-6 }}</span>
            </div>
            <p v-if="game.row.privateTracking" class="highlight">Private history · Verify thread</p>
            <p v-else-if="game.row.conflict" class="highlight">Conflicting IDs · Review in Discovery</p>
            <p v-else-if="game.row.review!=='open'" class="muted">{{ game.row.review==='accepted'?'Reviewed':'Deferred' }}</p>
            <p v-if="game.row.queued" class="muted">Queued for missing details</p>
          </div>
          <div class="metrics">
            <strong>{{ game.status }}</strong>
            <span>{{ game.rating == null ? 'Unrated' : (game.grade ? game.grade+' · ' : '')+game.rating+'/10' }}</span>
            <span>{{ game.played ? 'Played' : game.unstarted ? 'Unstarted' : 'Activity unknown' }}{{ game.lastPlayed ? ' · '+game.lastPlayed : '' }}</span>
          </div>
          <div class="metrics">
            <strong :class="{highlight:game.update==='yes'}">{{ game.update==='yes'?'Has update':game.update==='no'?'No update':'Update unknown' }}</strong>
            <span>{{ game.installed==='yes' ? 'Installed '+(game.row.installedVersion||'') : game.installed==='no' ? 'Not installed' : 'Install unknown' }}</span>
            <span v-if="game.release">Latest {{ game.release }} · {{ game.row.freshness }}</span>
            <span v-else-if="game.row.details.version">Captured {{ game.row.details.version }}</span>
          </div>
          <a :href="game.row.returnUrl" target="_blank" rel="noreferrer noopener">Open F95</a>
        </article>
      </div>
      <p v-if="!rows.length" class="panel">Save a thread with Add interest or link Browser to this account and use Save interest from the Game Inbox.</p>
      <p v-else-if="!visible.length" class="panel">No games match these filters. Clear filters to return to your library.</p>
      <div v-if="pages>1" class="toolbar">
        <button class="secondary" :disabled="page<=1" @click="page--">Previous page</button>
        <span>Page {{ page }} of {{ pages }}</span>
        <button class="secondary" :disabled="page>=pages" @click="page++">Next page</button>
      </div>
    </template>
  </div>
</template>

<script setup>
import {computed,onMounted,onUnmounted,reactive,ref,shallowRef,watch} from 'vue'
import {useRouter} from 'vue-router'
import {privateLibrary} from '../../services/PrivateLibraryService'
import {defaults,facts,filterGames} from '../../utils/privateGames'
import GameFilters from './GameFilters.vue'
import GamePage from './GamePage.vue'
import GameIntake from './GameIntake.vue'
const props=defineProps({owner:{type:String,required:true},thread:String,lookup:String})
const router=useRouter(),controller=new AbortController(),api=privateLibrary(props.owner,controller.signal)
const ready=ref(false),busy=ref(false),notice=ref('Loading your private games…'),error=ref(false)
const selected=ref([]),page=ref(1),size=ref(10),confirmReview=ref(false),mode=ref('')
const rows=shallowRef([]),filter=reactive(defaults()),presets=shallowRef({filters:[],revision:0})
const games=computed(()=>rows.value.map(facts))
const current=computed(()=>games.value.find(g=>g.row.externalId===props.thread))
const results=computed(()=>filterGames(games.value,filter))
const missing=computed(()=>games.value.filter(g=>g.missing.length&&g.row.state!=='ignored').length)
const pages=computed(()=>Math.max(1,Math.ceil(results.value.length/size.value)))
const visible=computed(()=>results.value.slice((page.value-1)*size.value,page.value*size.value))
const choices=computed(()=>visible.value.filter(g=>selected.value.includes(g.row.externalId)).map(g=>g.row))
const canQueue=computed(()=>choices.value.filter(r=>r.state!=='ignored'&&!r.conflict&&!r.queued&&facts(r).missing.length))
const allSelected=computed({get:()=>!!visible.value.length&&visible.value.length===choices.value.length,
  set:checked=>{selected.value=checked?visible.value.map(g=>g.row.externalId):[]}})
const queued=computed(()=>rows.value.filter(r=>r.queued&&!r.conflict&&r.state!=='ignored'))
const checking=ref(false),pause=ref(false)
const target=row=>({externalId:row.externalId,baseRevision:row.revision})
const toggle=value=>{mode.value=mode.value===value?'':value}
function clear(){selected.value=[];confirmReview.value=false}
watch([filter,size],()=>{page.value=1;clear()})
watch(page,clear)
watch(selected,()=>{confirmReview.value=false})
watch(pages,count=>{if(page.value>count)page.value=count})
watch(()=>props.thread,()=>{clear();mode.value='';notice.value='';pause.value=true})
onUnmounted(()=>{pause.value=true;controller.abort()})
onMounted(load)

function load(){
  return run(async()=>{
    const [all,settings]=await Promise.all([api.allGames(),api.filters()])
    rows.value=all
    presets.value=settings
    clear()
    ready.value=true
    notice.value=''
  })
}
async function run(task){
  if(busy.value)return
  busy.value=true
  error.value=false
  notice.value='Checking your library…'
  try{await task()}
  catch(failure){
    if(controller.signal.aborted)return
    error.value=true
    const data=failure.response?.data
    notice.value=data?.message||'Could not verify these changes. Reload the library before retrying.'
    if(data?.details?.retryAfter)notice.value+=' Wait '+data.details.retryAfter+' seconds.'
  }finally{busy.value=false}
}
function replace(updates) {
  const map=new Map(rows.value.map(row=>[row.externalId,row]))
  for(const row of updates)map.set(row.externalId,row)
  rows.value=[...map.values()]
}
function saveFilter(change){
  run(async()=>{
    presets.value=await api.filters({...change,baseRevision:presets.value.revision})
    notice.value=change.action==='save'?'Search saved to this account.':'Saved search removed.'
  })
}
function review(decision){change('review',choices.value.map(r=>({...target(r),decision})))}
function change(action,changes,onSuccess){
  if(!changes.length||changes.length>50)return
  run(async()=>{
    const {rows:saved}=await api.manage(action,changes)
    replace(saved)
    clear()
    onSuccess?.()
    if(action==='save'&&!props.thread)await router.push('/discovery/games/'+saved[0].externalId)
    notice.value=action==='queue'?'Selections saved. Check the queue when ready.':
      action==='inventory'?'Inventory evidence saved for '+saved.length+' threads.':
      action==='remove'?'Interest removed. Tracking history is unchanged.':'Private library saved.'
  })
}
function checkOne(row,checkRelease=false){
  run(async()=>{
    let selected=row
    if(row.trackedOnly){
      const {rows:saved}=await api.manage('queue',[target(row)])
      replace(saved)
      selected=saved[0]
    }
    const result=await api.enrich(selected,checkRelease)
    replace([result.row])
    notice.value=result.source==='stored'?'Using stored details. Recent checks are reused for 24 hours.':
      result.row.freshness==='stale'?'Saved the available details. The provider’s version is stale.':'Saved the available details.'
  })
}
function runQueue(){
  run(async()=>{
    pause.value=false
    checking.value=true
    let count=0
    try{
      for(const row of queued.value.slice(0,5)){
        if(count)await new Promise(resolve=>setTimeout(resolve,3100))
        if(pause.value||controller.signal.aborted)break
        notice.value='Checking F95 '+row.externalId+' · '+count+' processed'
        const result=await api.enrich(row)
        replace([result.row])
        count++
      }
      notice.value=count+' processed. '+queued.value.length+' still queued.'
    }finally{checking.value=false}
  })
}
</script>
<style scoped>
.list { border-top: 1px solid var(--clr-border); }
.row { display: grid; align-items: start; grid-template-columns: 1.4rem minmax(12rem,1fr) minmax(9rem,.5fr) minmax(9rem,.5fr) auto;
  gap: 1rem; border-bottom: 1px solid var(--clr-border); padding: 1.15rem .6rem; margin: 0; }
.row > * { margin-block: 0; }
.row:focus-within, .row:hover { background: var(--clr-primary-800-1); }
.metrics { display: grid; gap: .25rem; font-size: .9rem; }
.row .excerpt { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; font-size: .91rem; margin-top: .4rem; }
.tags:not(:empty) { margin-top: .55rem; gap: .4rem; }
.size { display: flex; align-items: center; gap: .5rem; white-space: nowrap; }
.size select { width: auto; }
@media(max-width: 60rem) {
  .row { grid-template-columns: 1.3rem 1fr 1fr; gap: .75rem; }
  .primary { grid-column: 2/-1; }
  .metrics:first-of-type, .primary+.metrics, .row > a { grid-column: 2; }
}
@media(max-width: 32rem) {
  .row { grid-template-columns: 1.25rem 1fr; padding-inline: .2rem; }
  .metrics { grid-column: 2; }
}
</style>
