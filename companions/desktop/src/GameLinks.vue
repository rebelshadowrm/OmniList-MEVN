<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from "vue"
import { invoke } from "@tauri-apps/api/core"
import { open } from "@tauri-apps/plugin-dialog"
import { action, useLibrary } from "./library"
import { canLookUp, cluesFor, confirmationEffect, lookupDisclosure, lookupThread, previewThread, reviewScope, sourceLabel, undoEffect, type Listing, type RankedCopy, type ThreadPreview } from "./f95Review"
import { filters, filteredLinks, groupLinks, status, describeChoice, searchChoices, type CatalogResult,
  type Choice, type Copy, type Filter, type LinkRow, type LinkView, type Reviewed } from "./linkGames"

const props = defineProps<{ scope?: string[]; recovery?: boolean }>()
const emit = defineEmits<{ select: [media: string] }>()
const db = useLibrary()
const generation = db.accountGeneration
const view = ref<LinkView>(), filter = ref<Filter>("identify"), query = ref("")
const page = ref(1), limit = 15
const message = ref(""), progress = ref(""), error = ref("")
const dialog = ref<HTMLDialogElement>(), details = ref<HTMLDivElement>()
const modal = ref<"evidence" | "links" | "identify" | "undo">()
const plan = ref<LinkView>(), file = ref<Reviewed>(), path = ref("")
const compare = ref<Choice[]>([]), cancel = ref(false)
const manual = ref<LinkRow>(), copy = ref<Copy>(), reference = ref(""), term = ref("")
const selected = ref<ThreadPreview & {installation:string; evidence:string}>(), choices = ref<Choice[]>([]), searched = ref(false)
const ranked = shallowRef<Listing[]>()
const checkingTitle = ref(false)
const busy = computed(() => checkingTitle.value || db.busy || db.syncing || db.updatePending)
const rows = computed(() => view.value?.rows ?? []) // Only games from the active Library results.
const known = computed(() => view.value?.known === true && !db.syncFailed)
const filtered = computed(() => filteredLinks(rows.value, filter.value, query.value))
const pages = computed(() => Math.max(1, Math.ceil(filtered.value.length/limit)))
const shown = computed(() => filtered.value.slice((page.value-1)*limit,page.value*limit))
const ready = computed(() => known.value ? filtered.value.filter(row=>filter.value==="deferred" ? row.retryable : row.ready) : [])
const unresolved = computed(() => filtered.value.filter(row=>row.identify && row.installs.some(i=>i.editable)))
const approval = computed(() => plan.value?.rows.filter(row=>row.ready && row.approval) ?? [])
const create = computed(() => approval.value.filter(r=>r.pageState==="missing").length)
const selectedCopies = computed(() => approval.value.reduce((n,r)=>n+r.copies,0))
const prepared = computed(() => file.value?.rows.filter(r=>r.state==="confirm") ?? [])
const compareCount = computed(() => new Set(compare.value.map(c=>c.installation)).size)
const comparison = (item: Copy) => compare.value.filter(c=>c.installation===item.installation && c.evidence===item.evidence)
const suggestions = computed(() => {
  const seen = new Set<string>()
  if (!copy.value) return []
  const saved: Choice[] = (ranked.value || []).map(candidate => ({...candidate,reason:"f95_review"}))
  return [...choices.value,...comparison(copy.value),...copy.value.choices,...saved].filter(c=>{
    if (seen.has(c.id)) return false
    seen.add(c.id)
    return true
  })
})
const now = ref(Date.now())
const titleExpired = computed(() => !!selected.value?.expiresAt && now.value >= selected.value.expiresAt * 1000)
const expired = computed(() => !!view.value && now.value-view.value.checkedAt*1000>300_000)
const fmt = (time: number) => new Date(time*1000).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"})
const plural = (n:number, one:string, many=one+"s") => n.toLocaleString()+" "+(n===1 ? one : many)
const gameCount = (n:number) => plural(n,"game")
const copyCount = (n:number) => plural(n,"copy","copies")
const shortPath = (value:string) => value.split(/[\\/]/).filter(Boolean).slice(-2).join(" / ")
const version = (row: LinkRow) => row.installed.filter(Boolean).join(" / ") || (row.copies ? row.installs.map(c=>c.version).filter(Boolean).join(" / ") || "Unknown" : "—")
const why = (row: LinkRow) => row.hold || row.lastAttempt || (row.linked ? "Account confirmed" :
  row.pageState==="missing" ? "Verify with F95 and create a page" : "Use existing page")
const candidatesForRow = (row: LinkRow) => row.installs.some(i=>comparison(i).length || i.choices.length)
let timer: ReturnType<typeof setInterval>
let mounted = true
const active = () => mounted && generation===db.accountGeneration

watch([filter,query],()=>{page.value=1})
watch([modal,copy], async ([mode,item],_,onCleanup)=>{
  ranked.value=undefined
  if (mode!=="identify" || !item || !manual.value || !active()) return
  const details=db.entries.find(entry=>entry.id===item.installation)
  if (details?.f95Candidates) {
    ranked.value=details.f95Candidates
    return
  }
  let cancelled=false
  onCleanup(()=>{cancelled=true})
  try {
    const media=[...reviewScope(manual.value.media,db.media)]
    const answer=await action<{rows:RankedCopy[]}>("f95_discovery",{media})
    if (!cancelled && active()) ranked.value=answer.rows.find(row =>
      row.installation===item.installation && row.evidence===item.evidence)?.rankedCandidates
  } catch {
    // An optional comparison can fail without blocking a fresh native preview.
  }
})
watch(() => db.updatePending, pending => {if(pending) selected.value=undefined})
watch(pages, count=>{page.value=Math.min(count,page.value)})
watch(()=>db.syncFailed,failed=>{
  if (failed && view.value?.known) {
    invalidate()
    if (modal.value==="links") close()
  }
})
onMounted(()=>{
  timer=setInterval(()=>{now.value=Date.now()},5000)
  if (!props.recovery) void refresh()
})
onUnmounted(()=>{mounted=false;clearInterval(timer)})
watch(()=>db.linkRevision,()=>{if (active() && view.value && !modal.value && !db.busy) void refresh()})
function invalidate(){
  if (!view.value) return
  view.value.known=false
  view.value.counts.unknown=rows.value.length
  view.value.counts.ready=view.value.counts.linked=view.value.counts.unlinked=0
  for (const row of rows.value) {
    row.unknown=true
    row.ready=row.retryable=row.linked=row.unlinked=false
    row.status=row.visibility=row.entity=row.accountPlayed=row.accountInstalled=row.catalogTitle=undefined
    row.accountRating=undefined
    row.hold="Refresh to confirm account status."
  }
  filter.value="all"
}
async function task(label:string, work:()=>Promise<void>) {
  if (db.busy || db.updatePending || !active()) return
  db.busy=true
  progress.value=label
  error.value=""
  message.value=""
  cancel.value=false
  try {await work()}
  catch (reason) {if (active()) error.value=String(reason)}
  finally {
    if (generation===db.accountGeneration) db.busy=false
    progress.value=""
  }
}
async function reload(changed?: string){
  const result=await action<LinkView>("desktop_link_review")
  if (!active()) return
  const scope = new Set(props.scope || [])
  result.rows = result.rows.filter(row => scope.has(row.media) &&
    (row.identify || row.ready || row.deferred || row.unknown || row.hold || row.metadata || row.needsDetails || row.unlinked))
  result.counts.total = result.rows.length
  result.counts.copies = result.rows.reduce((sum,row) => sum + row.copies, 0)
  for (const key of [...Object.keys(filters),"deferred","unknown","saveOnly"] as Exclude<Filter,"all">[]) {
    result.counts[key] = result.rows.filter(row => row[key]).length
  }
  if (!view.value && !result.counts.identify) filter.value="all"
  view.value=result
  now.value=Date.now()
  db.syncFailed=!result.known
  db.inventory=result.inventory ?? null
  db.nextInventorySync=Date.now()+120_000
  if (result.known) db.lastSync=fmt(result.checkedAt)
  else filter.value="all"
  if (changed) await db.refresh(false,[changed])
  else await db.refresh()
}
async function refresh(){
  if (db.busy || db.syncing) {
    const stop=watch(busy,locked=>{if (!locked){stop();if(active()) void refresh()}})
    return
  }
  await task("Checking local copies and your account…",async()=>{
    try {await reload()}
    catch (e) {invalidate();throw e}
  })
}
function switchPage(offset:number){
  page.value+=offset
  details.value?.scrollIntoView({block:"start"})
}
async function show(name:typeof modal.value) {
  modal.value=name
  error.value=""
  await nextTick()
  if (!dialog.value?.open) dialog.value?.showModal()
  if(dialog.value) dialog.value.scrollTop=0
}
function close(){
  dialog.value?.close()
  modal.value=undefined
  selected.value=undefined
  plan.value=undefined
  file.value=undefined
  path.value=""
}
async function pageLink(id:string,privatePage=false) {
  try {await invoke("open_catalog_game",{id,privatePage})} catch (reason) {error.value=String(reason)}
}
async function threadLink(id:string) {
  try {await invoke("f95_open_thread",{id})} catch (reason) {error.value=String(reason)}
}
async function pickFile(){
  const chosen=await open({title:"Review saved matches",multiple:false,directory:false,filters:[{name:"OmniList Desktop matches",extensions:["json"]}]})
  if (typeof chosen!=="string" || !active()) return
  await task("Checking the saved evidence against these installed packages…",async()=>{
    path.value=chosen
    file.value=await action<Reviewed>("desktop_link_evidence",{path:chosen})
    await show("evidence")
  })
}
async function acceptFile(){
  if (!file.value) return
  const {approval,games,suggestions}=file.value
  await task("Rechecking the installed packages and saving your decisions…",async()=>{
    await action("desktop_link_evidence",{path:path.value,approval})
    close()
    filter.value="all"
    query.value=""
    await db.refresh()
    message.value="Confirmed "+gameCount(games)+" locally. "+plural(suggestions,"suggestion")+" for individual review. No account games added."
  })
}
async function preview(targets:LinkRow[]){
  if (!targets.length || !known.value) return
  await task("Verifying all "+gameCount(targets.length)+" in the selection…",async()=>{
    try {
      plan.value=await action<LinkView>("desktop_link_preview",{media:targets.map(r=>r.media)})
      await show("links")
    } catch (cause) {
      await reload().catch(invalidate)
      throw cause
    }
  })
}
async function link(){
  const groups=groupLinks(approval.value), total=approval.value.length
  if(!groups.length) return
  close()
  await task("Linking selected games…",async()=>{
    let processed=0, verified=0, held=0
    let pause=0
    try {
      for (const group of groups){
        if (cancel.value || !active()) break
        progress.value="Checked "+processed+" of "+gameCount(total)+" · "+verified+" linked"
        const result=await action<LinkView>("desktop_link_apply",{picks:group.map(({media,approval})=>({media,approval}))})
        processed+=group.length
        const confirmed=result.rows.filter(row=>row.linked && !row.hold).length
        verified+=confirmed
        held+=group.length-confirmed
        if (result.retryAt && result.retryAt*1000>Date.now()) {pause=result.retryAt;break}
      }
    } catch (e) {
      error.value="Interrupted. Refresh before retrying. Already saved games will be checked again. "+String(e)
    } finally {
      progress.value="Reading back your account…"
      await reload().catch(e=>{invalidate();throw e})
    }
    message.value=gameCount(verified)+" linked · "+held+" held · "+(total-processed)+" left to check."+
      (pause ? " Provider paused until "+fmt(pause)+"." : "")+" Use No match recorded to see the remaining games."
  })
}
async function recompare(){
  const media=unresolved.value.map(r=>r.media)
  if (!media.length) return
  await task("Comparing declared titles with the Website…",async()=>{
    compare.value=[]
    let checked=0
    for(let start=0;start<media.length;start+=25){
      if (cancel.value || !active()) break
      progress.value="Comparing "+Math.min(start+25,media.length)+" of "+gameCount(media.length)+" with the shared catalog…"
      const found=await action<{checked:number;matches: Choice[]}>("desktop_link_candidates",{media:media.slice(start,start+25)})
      compare.value.push(...found.matches)
      checked+=found.checked
    }
    message.value=plural(checked,"declared title")+" checked. "+plural(compareCount.value,"copy","copies")+" with suggestions to confirm."
  })
}
function identify(row:LinkRow,item?:Copy){
  manual.value=row
  copy.value=item ?? row.installs.find(i=>i.editable)
  if (!copy.value) return
  selected.value=undefined
  term.value=copy.value.title
  reference.value=""
  choices.value=[]
  searched.value=false
  void show("identify")
}
async function search(){
  if (!term.value.trim()) return
  selected.value=undefined
  await task("Searching the shared game catalog…",async()=>{
    choices.value=[]
    const response=await action<{results:CatalogResult[]}>("catalog_search",{query:term.value.trim(),origin:db.accountOrigin})
    choices.value=searchChoices(response.results)
    searched.value=true
  })
}
function pick(choice?:Choice){
  if (busy.value || !copy.value || (!choice && !reference.value.trim())) return
  const {installation,evidence}=copy.value
  const input=reference.value
  void task("Checking the thread reference…", async()=>{
    selected.value=undefined
    const answer=await previewThread(installation,evidence,choice?.id || input.trim())
    if (!active() || db.updatePending || modal.value!=="identify" || copy.value?.installation!==installation ||
        copy.value.evidence!==evidence || reference.value!==input) return
    selected.value={...answer,installation,evidence}
    await nextTick()
    dialog.value?.querySelector<HTMLElement>(".selection-preview")?.focus()
  })
}
async function checkTitle(){
  const seen=selected.value
  if (!active() || busy.value || !seen || !canLookUp(seen)) return
  const {installation,evidence}=seen
  const current=()=>active() && !db.updatePending && selected.value===seen && modal.value==="identify" &&
    copy.value?.installation===installation && copy.value.evidence===evidence
  if (!current()) return
  checkingTitle.value=true
  error.value=""
  try {
    const answer=await lookupThread(installation,evidence,seen)
    if (!current()) return
    selected.value={...answer,installation,evidence}
    now.value=Date.now()
    await nextTick()
    dialog.value?.querySelector<HTMLElement>(".selection-preview")?.focus()
  } catch (reason) {
    if (current()) error.value=String(reason)
  } finally {checkingTitle.value=false}
}
function nextUnresolved(after:string){
  const index=filtered.value.findIndex(row=>row.media===after)
  const search=[...filtered.value.slice(index+1),...filtered.value.slice(0,index)]
  return search.find(row=>row.media!==after && row.identify && row.installs.some(i=>i.editable))
}
async function saveIdentity(undo=false){
  const row=manual.value, item=copy.value, seen=selected.value, id=undo ? row?.thread : seen?.thread.id
  if (busy.value || !item || !row || !id) return
  if (!undo && (!seen || titleExpired.value || seen.installation!==item.installation || seen.evidence!==item.evidence)) return
  const next=nextUnresolved(row.media)
  await task(undo ? "Removing local confirmation…" : "Confirming the thread…",async()=>{
    selected.value=undefined
    await action("f95_review_thread",{installation:item.installation,evidence:item.evidence,reference:id,
      mode:undo?"undo":"confirm",...(!undo ? {reviewToken:seen!.reviewToken} : {})})
    if (!active()) return
    close()
    await reload(row.media)
    if (!active()) return
    const enrich=!undo && !seen?.byId && seen?.canEnrich && seen.fromSearch
    if (enrich) void db.linkInstalled(false,false)
    message.value=undo ? "Local confirmation removed. This match won’t be chosen automatically." :
      "Confirmed F95 "+id+" on this PC."+(enrich ? " Checking the account link." : "")
    if (!undo && next) {
      const current=unresolved.value.find(r=>r.media===next.media)
      if (current) identify(current)
    }
  })
}
function undo(row:LinkRow,item:Copy){
  manual.value=row
  copy.value=item
  void show("undo")
}
</script>
<template>
  <section class="panel link-page" aria-labelledby="link-title">
    <template v-if="recovery">
      <h2 id="link-title">Import saved matches</h2>
      <p>Restore earlier F95 match decisions from a Desktop review file. Each installation is checked before you confirm.</p>
      <button :disabled="busy" @click="pickFile">Choose saved matches</button>
      <p v-if="message || error || progress" role="status">{{ error || progress || message }}</p>
    </template>
    <template v-else>
    <div class="page-heading">
      <div>
        <h1 id="link-title" tabindex="-1">Review matches</h1>
        <p v-if="view">{{ gameCount(view.counts.total) }} needing review in these Library results ·
          {{ known ? "Account checked at "+fmt(view.checkedAt) : "Account status unknown" }}</p>
      </div>
      <div class="toolbar">
        <button :disabled="busy" @click="refresh">Refresh account</button>
      </div>
    </div>
    <p v-if="db.linkSummary" role="status">{{ db.linkSummary }}{{ db.searchingF95 ? " · Searching F95…" : "" }} {{ db.linkHint }}</p>
    <div v-if="view" class="counts" aria-label="Filter games">
      <button v-for="(label,key) in filters" :key="key" :aria-pressed="filter===key"
        :disabled="!known && key!=='identify'" @click="filter=filter===key?'all':key">
        <span>{{ label }}</span>
        <strong>{{ known || key==="identify" ? view.counts[key].toLocaleString() : "—" }}</strong>
      </button>
    </div>
    <small v-if="view">These filters can overlap. A gap can mean missing page details, an unverified page, a missing provider ID or a history change awaiting verification. No match recorded also includes games without an ID to check.</small>
    <div v-if="view" class="toolbar controls">
      <input v-model="query" type="search" aria-label="Search games" placeholder="Search titles, creators or F95 IDs" />
      <button :aria-pressed="filter==='all'" @click="filter='all';query=''">All in review</button>
      <button v-if="view.counts.deferred" :aria-pressed="filter==='deferred'" @click="filter='deferred'">Deferred · {{ view.counts.deferred }}</button>
      <button :disabled="busy || !unresolved.length" title="Check declared package titles against newly added OmniList pages" @click="recompare">Compare catalog</button>
      <button class="primary" :disabled="busy || !ready.length" @click="preview(ready)">{{ filter==='deferred' ? "Retry deferred lookups" : "Link all verified matches" }}<span v-if="ready.length"> · {{ ready.length }}</span></button>
    </div>
    <div v-if="view && (!known || expired)" class="notice" role="status">
      {{ !known ? "The account refresh failed. Membership is unknown until the Website responds." :
        "These counts are over five minutes old. Refresh to see current account evidence." }}
    </div>
    <div v-if="!modal && (message || progress || error)" class="notice" role="status">
      <span>{{ progress || error || message }}</span>
      <button v-if="progress && /^(Checked|Comparing|Linking)/.test(progress)" :disabled="cancel" @click="cancel=true">{{ cancel ? "Stopping…" : "Stop after batch" }}</button>
      <button v-if="!view && !progress" @click="refresh">Try again</button>
    </div>
    <template v-if="view">
      <div ref="details" class="paging">
        <span><strong>{{ filtered.length.toLocaleString() }}</strong> of {{ gameCount(view.counts.total) }}
          <template v-if="filter!=='all' && filter in filters"> · {{ filters[filter as keyof typeof filters] }}</template>
        </span>
        <div class="toolbar">
          <button v-if="view.counts.unknown" class="quiet" @click="filter='unknown'">{{ view.counts.unknown }} unknown</button>
          <button v-if="view.counts.saveOnly" class="quiet" @click="filter='saveOnly'">{{ view.counts.saveOnly }} save only</button>
          <button :disabled="page<=1" @click="switchPage(-1)">Previous</button>
          <span>Page {{ page }} of {{ pages }}</span>
          <button :disabled="page>=pages" @click="switchPage(1)">Next</button>
        </div>
      </div>
      <div v-if="shown.length" class="grid">
        <div class="cells headings" aria-hidden="true">
          <span>Game on this PC</span><span>Provider &amp; catalog</span><span>Account</span><span>Versions</span><span>Action</span>
        </div>
        <article v-for="row in shown" :key="row.media" class="cells" :aria-label="row.title" :data-media="row.media">
          <div>
            <button class="text title" @click="emit('select',row.media)">{{ row.title }}</button>
            <small>{{ row.copies>1 ? copyCount(row.copies)+" · " : "" }}{{ row.evidence.join(" · ") || "No confirmed evidence" }}</small>
            <details v-if="row.installs.length || row.sessions || row.rating!=null">
              <summary>Local details</summary>
              <small v-if="row.localStatus || row.rating!=null">{{ row.localStatus ? status(row.localStatus) : "Rated" }}<template v-if="row.rating!=null"> · {{ row.rating }}/10</template></small>
              <small v-if="row.sessions">{{ plural(row.sessions,"recorded session") }}</small>
              <div v-for="item in row.installs" :key="item.installation" class="install">
                <small>{{ item.source || item.reason.replaceAll("_"," ") }} · {{ item.version || "Version unknown" }}</small>
                <small>{{ item.path }}</small>
                <button v-if="item.editable" :disabled="busy" @click="identify(row,item)">Identify copy</button>
                <button v-if="item.confirmed && row.thread" :disabled="busy" @click="undo(row,item)">Review confirmation</button>
              </div>
            </details>
          </div>
          <div>
            <button v-if="row.thread" class="text" @click="threadLink(row.thread)">F95 {{ row.thread }} ↗</button>
            <span v-else-if="!row.references.length">ID unknown</span>
            <small v-for="ref in row.references" :key="ref">{{ ref }}</small>
            <button v-if="row.legacyPage && row.tracking" class="text" @click="pageLink(row.tracking,true)">Page awaiting sync ↗</button>
            <button v-else-if="row.entity" class="text" :title="row.catalogTitle" @click="pageLink(row.entity)">OmniList page ↗</button>
            <small v-else-if="!row.missing?.includes('catalog page')">{{ row.unknown ? "Page unverified" : "No linked page" }}</small>
            <small v-if="row.creator">{{ row.creator }}</small>
            <small v-if="row.missing?.length" class="missing">Missing {{ row.missing.join(", ") }}</small>
          </div>
          <div>
            <strong :class="{ positive:row.linked || row.ready }">{{ row.unknown ? "Unknown" : row.linked ? status(row.status) : row.deferred ? "Deferred" : row.ready ? "Ready to link" : row.saveOnly ? "Save only" : "No match recorded" }}</strong>
            <small v-if="row.linked">{{ row.needsDetails ? "Page needs details" : "Identified OmniList page" }}<template v-if="row.accountRating!=null"> · {{ row.accountRating }}/10</template></small>
            <small v-if="!row.linked || row.hold">{{ why(row) }}</small>
            <small v-if="row.retryAt && row.retryAt*1000>now">Retry after {{ fmt(row.retryAt) }}</small>
            <small v-if="row.linked && row.accountInstalled && !row.installed.includes(row.accountInstalled)">Account install {{ row.accountInstalled }}</small>
            <small v-if="row.accountPlayed && row.playedVersion && row.accountPlayed!==row.playedVersion">Account played {{ row.accountPlayed }}</small>
          </div>
          <dl>
            <dt>Installed</dt><dd>{{ version(row) }}</dd>
            <dt>Played</dt><dd>{{ row.playedVersion || row.accountPlayed || (row.savePlayed ? "Save slots found" : "—") }}</dd>
            <dt>Latest</dt><dd>{{ row.latest || "—" }}</dd>
          </dl>
          <div class="row-action">
            <button v-if="row.ready || row.retryable" :disabled="busy" @click="preview([row])">{{ row.deferred ? "Retry" : "Link" }}</button>
            <button v-else-if="row.identify && row.installs.some(i=>i.editable)" :disabled="busy" @click="identify(row)">{{ candidatesForRow(row) ? "Review ID" : "Identify" }}</button>
            <button v-else :disabled="busy" @click="emit('select',row.media)">Details</button>
          </div>
        </article>
      </div>
      <div v-else class="empty">
        <h2>{{ rows.length ? "No games match these filters" : "No matches need review in these results" }}</h2>
        <button v-if="rows.length" @click="filter='all';query=''">Show all in review</button>
        <p v-else>Return to Library and adjust the filters to check other games.</p>
      </div>
      <div class="paging footer">
        <span>Progress and ratings follow your profile. Installation details, backups and saves stay private.</span>
        <div class="toolbar" v-if="pages>1">
          <button :disabled="page<=1" @click="switchPage(-1)">Previous</button><span>{{ page }} / {{ pages }}</span>
          <button :disabled="page>=pages" @click="switchPage(1)">Next</button>
        </div>
      </div>
    </template>
    </template>
    <dialog ref="dialog" aria-labelledby="review-title" @cancel.prevent="!busy && close()">
      <template v-if="modal==='links' && plan">
        <h2 id="review-title">Link {{ gameCount(approval.length) }} to OmniList?</h2>
        <p>{{ copyCount(selectedCopies) }} installed across all matching pages · {{ approval.length-create }} shared pages to reuse · {{ create }} to verify and create.</p>
        <p>New list entries follow your profile. Existing ratings, statuses and history stay intact. Confirmed sessions and versions are included where known. A failed provider lookup stays for retry.</p>
        <div class="review-list">
          <div v-for="row in plan.rows" :key="row.media" class="review-row">
            <div><strong>{{ row.title }}</strong><small>{{ copyCount(row.copies) }} · Installed {{ version(row) }} · Played {{ row.playedVersion || "—" }} · Latest {{ row.latest || "—" }}</small></div>
            <button v-if="row.thread" class="text" @click="threadLink(row.thread)">F95 {{ row.thread }} ↗</button>
            <div><strong>{{ !row.ready ? "Held" : row.pageState==="missing" ? "Verify and create" : "Reuse page" }}</strong>
              <small v-if="!row.ready">{{ row.hold || "Already linked" }}</small>
              <small v-else>{{ row.localStatus ? status(row.localStatus) : "Plan to play" }}<template v-if="row.rating!=null"> · {{ row.rating }}/10</template><template v-if="row.sessions"> · {{ plural(row.sessions,"session") }}</template></small>
            </div>
          </div>
        </div>
        <div class="actions"><button :disabled="busy" @click="close">Cancel</button><button class="primary" :disabled="busy || !approval.length" @click="link">Link {{ gameCount(approval.length) }}</button></div>
      </template>
      <template v-else-if="modal==='evidence' && file">
        <h2 id="review-title">Review saved matches</h2>
        <p>{{ gameCount(file.games) }} · {{ copyCount(file.copies) }} with current package evidence · {{ file.suggestions }} for individual review · {{ file.held }} held.</p>
        <p>Confirm these local thread IDs and load weaker matches as suggestions. Linking to your account is a separate step.</p>
        <div class="review-list">
          <div class="review-row" v-for="hint in file.rows" :key="hint.installation">
            <div><strong>{{ hint.local || hint.title }}</strong><small>{{ hint.title }}<template v-if="hint.creator"> · {{ hint.creator }}</template></small></div>
            <button class="text" @click="threadLink(hint.thread)">F95 {{ hint.thread }} ↗</button>
            <div><strong>{{ hint.state==="confirm" ? "Confirm" : hint.state==="suggest" ? "Suggestion" : "Held" }}</strong><small>{{ hint.message }}</small></div>
          </div>
        </div>
        <div class="actions"><button :disabled="busy" @click="close">Cancel</button><button class="primary" :disabled="busy || !(file.suggestions+file.copies)" @click="acceptFile">{{ prepared.length ? "Confirm "+copyCount(file.copies) : "Load suggestions" }}</button></div>
      </template>
      <template v-else-if="modal==='identify' && manual && copy">
        <h2 id="review-title">Identify {{ manual.title }}</h2>
        <p>{{ copy.source || "Installation" }} · {{ copy.title }}<template v-if="copy.creator"> · {{ copy.creator }}</template> · {{ copy.version || "Version unknown" }}</p>
        <small class="location" :title="copy.path">{{ shortPath(copy.path) }}</small>
        <form class="toolbar" @submit.prevent="search">
          <input v-model="term" type="search" aria-label="Catalog title" maxlength="200" placeholder="Search the game catalog" />
          <button :disabled="busy || !term.trim()">Search catalog</button>
        </form>
        <small v-if="searched && !choices.length">No exact F95 references in these results. Try another title or paste a thread.</small>
        <div v-if="suggestions.length" class="review-list suggestions">
          <div v-for="choice in suggestions" :key="choice.id" class="review-row">
            <div><strong>{{ choice.title }}</strong><small>{{ describeChoice(choice.reason) }}<template v-if="choice.creator"> · {{ choice.creator }}</template></small>
              <small v-if="cluesFor(choice,ranked)">{{ cluesFor(choice,ranked) }}</small>
            </div>
            <div><button class="text" @click="threadLink(choice.id)">F95 {{ choice.id }} ↗</button>
              <button v-if="choice.entity" class="text" @click="pageLink(choice.entity)">OmniList page ↗</button>
            </div>
            <button :disabled="busy" @click="pick(choice)">Review ID</button>
          </div>
        </div>
        <form class="toolbar" @submit.prevent="pick()">
          <input v-model="reference" type="search" aria-label="F95 ID or URL" placeholder="Paste an F95 ID or thread URL" :disabled="busy" @input="selected=undefined" />
          <button :disabled="busy || !reference.trim()">Check ID</button>
        </form>
        <div v-if="selected" class="selection-preview" tabindex="-1">
          <template v-if="selected.fromSearch || selected.byId">
            <strong>{{ selected.thread.title }} · {{ selected.thread.creator || "Developer unknown" }}</strong>
            <small>{{ sourceLabel(selected) }}</small>
            <small v-if="selected.fromSearch && cluesFor(selected.thread,ranked,true)">{{ cluesFor(selected.thread,ranked,true) }}</small>
          </template>
          <strong v-else>Unverified number. Check the edition on F95.</strong>
          <button class="text" @click="threadLink(selected.thread.id)">F95 {{ selected.thread.id }} ↗</button>
          <div v-if="canLookUp(selected)" class="toolbar">
            <button :disabled="busy" @click="checkTitle">{{ checkingTitle ? "Looking up title…" : "Look up title" }}</button>
            <small>{{ lookupDisclosure }}</small>
          </div>
          <small v-if="titleExpired" role="alert">This title check expired. Check the ID and look up the title again.</small>
          <small>{{ confirmationEffect(selected) }}</small>
        </div>
        <div class="actions">
          <button :disabled="busy" @click="close">Close</button>
          <button v-if="nextUnresolved(manual.media)" :disabled="busy" @click="identify(nextUnresolved(manual.media)!)">Skip</button>
          <button v-if="selected" class="primary" :disabled="busy || titleExpired" @click="saveIdentity()">Confirm {{ selected.thread.id }}{{ nextUnresolved(manual.media) ? " and next" : "" }}</button>
        </div>
      </template>
      <template v-else-if="modal==='undo' && manual && copy">
        <h2 id="review-title">Remove this local confirmation?</h2>
        <p>{{ manual.title }} · F95 {{ manual.thread }}</p>
        <small :title="copy.path">{{ shortPath(copy.path) }}</small>
        <p>{{ undoEffect }}</p>
        <div class="actions"><button :disabled="busy" @click="close">Keep ID</button>
          <button :disabled="busy" @click="saveIdentity(true)">Remove local confirmation</button>
        </div>
      </template>
      <p v-if="error || progress" role="status">{{ progress || error }}</p>
    </dialog>
  </section>
</template>
<style scoped>
.link-page { min-width: 0; }
.page-heading { flex-wrap: wrap; }
.counts {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 10px;
  margin: 20px 0 16px;
}
.counts button {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  justify-content: space-between;
  gap: 5px;
  padding: 13px 16px;
  text-align: left;
  background: var(--panel);
  color: var(--muted);
  font-weight: 500;
}
.counts strong { color: var(--foreground); font-size: 25px; line-height: 1.2; font-variant-numeric: tabular-nums; }
.counts [aria-pressed="true"] { border-color: var(--accent); background: var(--raised); color: var(--accent); }
.counts [aria-pressed="true"] strong { color: inherit; }
.controls { margin-bottom: 13px; }
.controls input { min-width: 195px; }
.paging, .notice, .actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.paging { padding: 7px 0 12px; font-size: 13px; color: var(--muted); }
.paging strong { color: var(--foreground); }
.paging button { padding: 4px 10px; }
.footer { margin-top: 8px; }
.notice { padding: 11px 14px; margin: 8px 0; background: var(--raised); border-left: 3px solid var(--accent); }
.grid { border: 1px solid var(--line); border-radius: 9px; background: var(--panel); overflow: clip; }
.cells {
  display: grid;
  grid-template-columns: minmax(0, 1.45fr) minmax(0, 1fr) minmax(0, 1.16fr) minmax(112px, .85fr) 87px;
  gap: clamp(10px, 1.6vw, 28px);
  align-items: start;
  padding: 15px 17px;
  overflow-wrap: anywhere;
}
.headings { position: sticky; top: 0; padding-block: 10px; color: var(--muted); font-size: 12px; font-weight: 600; background: var(--raised); }
.cells + .cells { border-top: 1px solid var(--line); }
article:hover { background: color-mix(in srgb, var(--raised) 50%, var(--panel)); }
small { display: block; margin-top: 2px; overflow-wrap: anywhere; }
.text { display: block; color: var(--accent); border: 0; background: none; padding: 0; text-align: left; font-size: 13px; }
.text + .text { margin-top: 4px; }
.text:hover { text-decoration: underline; }
.title { font-size: 15px; font-weight: 650; color: var(--foreground); }
.positive { color: var(--accent); }
summary { font-size: 12px; color: var(--muted); margin-top: 5px; width: fit-content; }
.install { margin-block: 7px; }
.install button { font-size: 12px; padding: 4px 6px; margin-top: 6px; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 2px 10px; margin: 0; font-size: 13px; }
dt { color: var(--muted); }
dd { margin: 0; font-variant-numeric: tabular-nums; }
.row-action { align-self: center; }
.row-action button { width: 100%; padding-inline: 5px; }
dialog {
  width: min(780px, calc(100vw - 36px));
  max-height: calc(100vh - 40px);
  padding: 25px;
  background: var(--panel);
  color: var(--foreground);
  border: 1px solid var(--line);
  border-radius: 12px;
  box-shadow: 0 12px 60px var(--shadow);
  overflow-y: auto;
}
dialog::backdrop { background: color-mix(in srgb, var(--sidebar) 74%, transparent); }
dialog h2 { font-size: 23px; }
dialog p { margin: 6px 0 12px; }
dialog input { flex: 1; min-width: 0; }
dialog form { margin-top: 17px; }
.actions { justify-content: flex-end; margin: 20px 0 0; }
.location { font-size: 12px; }
.review-list { border: 1px solid var(--line); border-radius: 7px; background: var(--field); max-height: min(45vh, 485px); overflow: auto; }
.review-row { display: grid; grid-template-columns: minmax(0, 1.65fr) 114px minmax(0, 1fr); gap: 12px; align-items: center; padding: 12px 14px; overflow-wrap: anywhere; }
.review-row + .review-row { border-top: 1px solid var(--line); }
.suggestions { margin-top: 12px; max-height: 26vh; }
.suggestions .review-row { grid-template-columns: minmax(0, 1fr) 130px 100px; }
.selection-preview { background: var(--raised); border-radius: 6px; margin-top: 16px; padding: 15px; }
.selection-preview .text { margin-block: 5px; }
@media(max-width: 1100px) {
  .cells { padding: 12px; gap: 12px; grid-template-columns: minmax(0,1.15fr) minmax(0,1fr) minmax(0,1fr) minmax(105px,.85fr) 76px; }
  .row-action button { font-size: 13px; }
  .counts button { padding: 10px 12px; }
}
@media(max-width: 930px) {
  .cells { grid-template-columns: 1.2fr 1fr 1fr; gap: 12px; }
  .headings { display: none; }
  .row-action { justify-self: end; }
  .row-action button { padding-inline: 15px; }
  dl { grid-template-columns: auto 1fr auto 1fr auto 1fr; grid-column: span 2; }
  .counts { gap: 6px; }
  .counts button { padding: 9px; font-size: 12px; }
}
</style>
