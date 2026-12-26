<script setup lang="ts">
import {computed, onBeforeUnmount, ref} from "vue"
import {action, useLibrary} from "./library"

type Target = {
  media:string; approval:string; id:string; title:string; providerTitle:string; copies:number; pending?:boolean; deferred?:boolean; manual?:boolean; canonicalPage?:{mediaId:string}
}
type Update = { title:string; id:string; provider:string; receipt:string; current:boolean }
type Held = { title:string; pageTitle?:string; media?:string; copies:number; reason:string; approval?:string }
type Preview = { supported:boolean; held:number; candidates:Target[]; recent:Update[]; heldPages?:Held[] }
type Result = { promoted:number; held:number; personalConflicts?:number; retryAt?:number }
const props = defineProps<{disabled:boolean}>()
const emit = defineEmits<{error:[message:string]; recover:[approval:string]}>()
const db = useLibrary()
const state = ref<Preview>()
const selected = ref<string[]>([])
const message = ref("")
const pendingUndo = ref("")
const recovery = ref<Held>()
const holdMessage = ref("")
const needsRefresh = ref(false)
const paused = ref(false)
const saving = ref(false)
const undoing = ref(false)
let scope = ""
let active = true
const live = () => active && !!db.account && scope === db.accountGeneration
const rows = computed(() => state.value?.supported ? state.value.candidates : [])
const pickedIds = computed(() => new Set(selected.value))
const targets = computed(() => rows.value.filter(row=>pickedIds.value.has(row.approval)))
const holdOnly = computed(() => !targets.value.length && rows.value.some(row=>!row.deferred))
const busy = computed(() => saving.value || undoing.value || !!pendingUndo.value || !!recovery.value)
const ready = computed(() => targets.value.length > 0 && !busy.value && !needsRefresh.value)
const blocked = computed(() => props.disabled || undoing.value || db.busy || db.syncing || db.linking ||
  db.pairingF95 || db.scanning || db.updatePending || !live() || needsRefresh.value)
const request = <T,>(mode:string, extra:Record<string,unknown>={}) =>
  action<T>("desktop_page_review",{mode,...extra})
onBeforeUnmount(() => { active=false })

async function read(keep=false) {
  const next=await request<Preview>("preview")
  if (!live()) return
  const prior=new Map(targets.value.map(row=>[row.media,row.approval]))
  state.value=next
  selected.value=rows.value.filter(r=>keep ? prior.get(r.media)===r.approval : !r.deferred).map(r=>r.approval)
  pendingUndo.value=""
  recovery.value=undefined
  needsRefresh.value=false
}
async function preview() {
  scope=db.accountGeneration
  needsRefresh.value=true
  state.value=undefined
  message.value=""
  selected.value=[]
  pendingUndo.value=""
  recovery.value=undefined
  holdMessage.value=""
  try { await read() }
  catch(error) {
    if (live()) message.value="Page check unavailable. Refresh the preview before applying changes. " + String(error)
  }
}
// Save the full visible set once, before even the first local match. This
// keeps automation from picking up unchecked pages after a pause or crash.
async function hold() {
  if (!live() || db.updatePending || needsRefresh.value) throw Error("Refresh this preview before continuing.")
  if (!rows.value.length) return
  const pages=rows.value.map(row=>({media:row.media,selected:pickedIds.value.has(row.approval)}))
  const failed="Couldn’t verify every page choice. No matches were submitted. Check the preview before continuing."
  if (new Set(pages.map(row=>row.media)).size!==pages.length || pages.some(row=>!row.media) ||
    new Set(rows.value.map(row=>row.approval)).size!==pages.length || rows.value.some(row=>!row.approval)) throw Error(failed)
  holdMessage.value=""
  const result=await action<{held:number}>("desktop_page_hold",{pages}).catch(()=>undefined)
  if (!live()) return
  if (result?.held!==pages.length) throw Error(failed)
  const skipped=pages.filter(p=>!p.selected).length
  rows.value.forEach((row,index)=>{ row.deferred=!pages[index].selected })
  holdMessage.value=skipped ? skipped+(skipped===1 ? " page stays" : " pages stay")+" on hold during automatic linking." : ""
}
function canRecover(row:Held) {
  return /^[a-f0-9]{64}$/i.test(row.approval || "")
}
function confirmRecovery(row:Held) {
  if (blocked.value || !row.approval || !canRecover(row) || recovery.value!==row ||
    !state.value?.heldPages?.includes(row)) return
  recovery.value=undefined
  emit("recover",row.approval)
}
function closePrompt(event:Event,which:"undo"|"recover") {
  if ((event.currentTarget as HTMLDetailsElement).open || db.busy) return
  if (which==="recover") recovery.value=undefined
  else pendingUndo.value=""
}
async function recheck() {
  if (!live()) return
  needsRefresh.value=true
  if (db.updatePending) return
  await read(true)
}
async function apply() {
  if (!ready.value || !live() || saving.value) return
  saving.value=true
  paused.value=false
  message.value="Checking the selected pages…"
  let applied=0, held=0, personalConflicts=0
  try {
    // Preserve the user's exact selection across a fresh account read. Newly
    // discovered targets and any changes to the approved copies need a new preview.
    const picked=[...targets.value]
    await read(true)
    if (!live() || db.updatePending) return
    const safe = new Map(targets.value.filter(row=>!row.pending).map(row=>[row.media,row.approval]))
    const queue = picked.filter(row=>safe.get(row.media)===row.approval)
    held = picked.length-queue.length
    let resume=""
    for (const row of queue) {
      if (!live() || paused.value || db.updatePending) break
      message.value="Checking " + row.providerTitle + " · " + applied + " updated"
      const result=await request<Result>("apply",{media:row.media,approval:row.approval})
      if (!live()) return
      personalConflicts += result.personalConflicts || 0
      if (result.promoted) applied++
      else if (result.retryAt && result.retryAt*1000>Date.now()) {
        resume=" Try again after "+new Date(result.retryAt*1000).toLocaleTimeString()+"."
        break
      }
      else held++
    }
    if (live()) {
      message.value=(paused.value ? "Paused. " : "") + applied + (applied===1 ? " page updated." : " pages updated.") +
        (held ? " "+held+" held for review." : "")+
        (personalConflicts ? " Compare the existing list entries to resolve differences in personal data." : "")+resume
      await recheck()
    }
  } catch (error) {
    if (live()) {
      message.value=applied+" verified. Refresh the preview to check any interrupted update."
      emit("error",String(error))
      // A lost acknowledgement may hide a successful update. Never offer
      // the stale approval again unless a fresh preview confirms it.
      try { await recheck() } catch { /* Refresh preview remains available. */ }
    }
  } finally { saving.value=false }
}
async function undo(row:Update) {
  if (blocked.value || pendingUndo.value!==row.receipt || !live() || !row.current) return
  db.busy=true
  undoing.value=true
  try {
    const result=await request<{restored:boolean;refreshRequired?:boolean}>("undo",{receipt:row.receipt})
    if (!live()) return
    if (!result.restored) throw Error("Refresh the game before undoing this update.")
    message.value="Restored "+row.title+". Its local installation links are unchanged." +
      (result.refreshRequired ? " Refresh the account before undoing local matches." : "")
    await db.refresh()
    if (live()) await recheck()
  } catch(error) {
    if (live()) {
      emit("error",String(error))
      try { await recheck() } catch { /* Refresh preview remains available. */ }
    }
  } finally {
    pendingUndo.value=""
    undoing.value=false
    if (scope===db.accountGeneration) db.busy=false
  }
}
defineExpose({preview,hold,apply,recheck,holdOnly,needsRefresh,ready,busy})
</script>
<template>
  <section v-if="state || message">
    <h3>Existing OmniList pages</h3>
    <details v-if="state?.heldPages?.length" open @toggle="closePrompt($event,'recover')">
      <summary>Pages needing attention ({{ state.heldPages.length }})</summary>
      <ul>
        <li v-for="(row,index) in state.heldPages" :key="row.media || row.approval || index">
          <strong>{{ row.title }}</strong><template v-if="row.pageTitle && row.pageTitle!==row.title"> → {{ row.pageTitle }}</template>
          · {{ row.copies }} {{ row.copies===1 ? "installation" : "installations" }}
          <small>{{ row.reason }}</small>
          <template v-if="recovery===row">
            <p>Restore the original link to {{ row.pageTitle || row.title }} on this PC?
              The online page, rating, progress and game files stay unchanged.</p>
            <button :disabled="blocked" @click="confirmRecovery(row)">Confirm local restore</button>
            <button :disabled="db.busy" @click="recovery=undefined">Cancel</button>
          </template>
          <button v-else-if="canRecover(row)" :disabled="blocked || busy" @click="recovery=row">Restore local link</button>
        </li>
      </ul>
    </details>
    <p v-if="state && !state.supported">This Website does not support reversible page updates yet.
      Local links can still be checked. Your public pages will stay as they are.</p>
    <template v-else-if="state">
      <p v-if="state.candidates.length">Add verified F95 details to the selected pages.
        Each keeps its address, rating and progress. When you apply, unchecked pages stay on hold
        during automatic linking. Select them later to update them.</p>
      <p v-else-if="!saving">No existing pages are ready to update.</p>
      <details v-if="state.candidates.length" open>
        <summary>{{ selected.length }} of {{ state.candidates.length }} selected</summary>
        <ul>
          <li v-for="row in state.candidates" :key="row.approval">
            <label>
              <input type="checkbox" :value="row.approval" v-model="selected" :disabled="blocked || busy" />
              <strong>{{ row.title }}</strong>
              <span v-if="row.providerTitle!==row.title"> → {{ row.providerTitle }}</span> · F95 #{{ row.id }}
            </label>
            <small v-if="row.canonicalPage">Use the existing OmniList page for this thread</small>
            <small v-if="row.pending">Only if the local match is confirmed</small>
            <small v-else-if="row.manual">You chose this listing for the installed game.</small>
            <small v-if="row.deferred">On hold for automatic linking</small>
          </li>
        </ul>
      </details>
      <p v-if="state.held">{{ state.held }} held for review because the page, copies or source need confirmation.</p>
      <details v-if="state.recent.length" @toggle="closePrompt($event,'undo')">
        <summary>Recent page updates ({{ state.recent.length }})</summary>
        <ul>
          <li v-for="row in state.recent" :key="row.receipt">
            <strong>{{ row.title }}</strong> · {{ row.provider }} {{ row.id }}
            <small v-if="!row.current">This entry has changed. Review it on OmniList.</small>
            <template v-else-if="pendingUndo===row.receipt">
              <p>Restore the prior details and remove only this added source? Local matches stay in place.</p>
              <button :disabled="blocked" @click="undo(row)">Restore page</button>
              <button :disabled="blocked" @click="pendingUndo=''">Cancel</button>
            </template>
            <button v-else :disabled="blocked || busy" @click="pendingUndo=row.receipt">Undo page update</button>
          </li>
        </ul>
      </details>
    </template>
    <p role="status" v-if="holdMessage">{{ holdMessage }}</p>
    <p role="status" v-if="message">{{ message }}</p>
    <button v-if="saving" :disabled="paused" @click="paused=true">{{ paused ? "Pausing…" : "Pause after this page" }}</button>
  </section>
</template>
<style scoped>
h3 { margin: 18px 0 0; font-size: 16px; }
ul { list-style: none; padding: 0; max-height: 26vh; overflow: auto; }
li { padding: 8px 0; overflow-wrap: anywhere; border-top: 1px solid var(--line); }
summary { color: var(--accent); cursor: pointer; }
small { display: block; color: var(--muted); }
button { margin-inline-start: 6px; }
</style>
