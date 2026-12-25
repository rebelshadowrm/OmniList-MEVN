<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue"
import { action, useLibrary } from "./library"
import PageReview from "./PageReview.vue"

type Proposal = {
  thread: string
  title: string
  creator: string
  installations: { installation: string; basis: string }[]
  state?: "pending" | "linked" | "held" | "undone"
  reason?: string
}
type Review = {
  digest?: string
  receipt?: string
  undoReceipt?: string
  undoCount?: number
  count: number
  copies: number
  candidates: Proposal[]
  pending?: number
  held?: number
  holds?: { thread: string; title: string; reason: string }[]
  confirmed?: number
  retryAt?: number
}
type Undo = { undone: number; protected: number; cancelled: number }

const db = useLibrary()
const generation = db.accountGeneration
const dialog = ref<HTMLDialogElement>()
const pages = ref<InstanceType<typeof PageReview>>()
const review = ref<Review>()
const phase = ref<"preview" | "checking" | "saving" | "undo" | "recover" | "">("")
const error = ref("")
const message = ref("")
const confirmUndo = ref(false)
const pause = ref(false)
const active = ref(true)
const current = () => active.value && !!db.account && generation === db.accountGeneration
const working = computed(() => !!phase.value)
const blocked = computed(() => !current() || db.busy || db.syncing || db.linking ||
  db.pairingF95 || db.updatePending || db.scanning || pages.value?.busy)
const locals = computed(() => review.value?.receipt ? review.value.pending : review.value?.count)
const holdOnly = computed(() => !locals.value && pages.value?.holdOnly)
const canApply = computed(() => !blocked.value && !working.value && !confirmUndo.value &&
  !pages.value?.needsRefresh && !!review.value && (!!locals.value || pages.value?.ready || holdOnly.value))
const byTime = (seconds: number) => new Date(seconds * 1000).toLocaleTimeString()
const copyCount = (n: number) => n + (n === 1 ? " installation" : " installations")
const read = () => action<Review>("desktop_link_safe", { mode: "preview" })
function fail(text: string) {
  if (current()) error.value = text
}
let stopWaiting: (() => void) | undefined
function requestPause() {
  pause.value = true
  stopWaiting?.()
}
watch(() => db.updatePending, pending => {
  if (pending && phase.value === "checking") requestPause()
})
onBeforeUnmount(() => {
  active.value = false
  requestPause()
})
function close(event?: Event) {
  if (working.value || pages.value?.busy) {
    event?.preventDefault()
    if (phase.value === "checking") requestPause()
    return
  }
  dialog.value?.close()
}

async function reload() {
  review.value = undefined
  const next = await read()
  if (!current()) return
  await db.refresh()
  if (!current()) return
  await pages.value?.recheck()
  if (current()) review.value = next
}
async function run(task: Exclude<typeof phase.value, "">, work: () => Promise<void>) {
  if (blocked.value || working.value || !current()) return
  db.busy = true
  error.value = ""
  message.value = ""
  pause.value = false
  confirmUndo.value = false
  phase.value = task
  try {
    await work()
  } catch (cause) {
    if (!current()) return
    fail(String(cause))
    // A reply can be lost after a group commits. Reopen the durable job
    // rather than resubmitting an approval based on the old preview.
    if (task !== "preview" && !db.updatePending) {
      try { await reload() } catch { /* Keep the error and offer a fresh preview. */ }
    }
  } finally {
    if (generation === db.accountGeneration) db.busy = false
    phase.value = ""
  }
}
async function preview(event?: MouseEvent) {
  if (blocked.value || !current()) return
  if (event) {
    const trigger = event.currentTarget as HTMLElement
    trigger.closest("details")?.removeAttribute("open")
    dialog.value?.showModal()
  }
  review.value = undefined
  await run("preview", async () => {
    const next = await read()
    if (!current()) return
    review.value = next
    await pages.value?.preview()
  })
}
async function apply() {
  if (!canApply.value) return
  await run("checking", async () => {
    // These are one user decision. Do not start local work that could trigger
    // an automatic page update until every checkbox has been acknowledged.
    const onlyHolds = holdOnly.value
    if (!pages.value) throw Error("Refresh the page preview before continuing.")
    await pages.value.hold()
    if (!current() || db.updatePending || onlyHolds) return
    let changed = false
    while (current() && !pause.value && !db.updatePending && locals.value && review.value) {
      const job = review.value
      const wait = (job.retryAt || 0) * 1000 - Date.now()
      if (wait > 8000) {
        message.value = "F95 asked us to wait. Resume after " + byTime(job.retryAt!) + "."
        break
      }
      if (wait > 0) {
        await new Promise<void>(resolve => {
          const timer = window.setTimeout(resolve, Math.ceil(wait) + 40)
          stopWaiting = () => { window.clearTimeout(timer); resolve() }
        })
        stopWaiting = undefined
      }
      if (pause.value || !current() || db.updatePending) break
      const next = await action<Review>("desktop_link_safe", job.receipt
        ? { mode: "resume", receipt: job.receipt }
        : { mode: "apply", approval: job.digest })
      if (!current()) return
      review.value = next
      changed ||= next.confirmed !== job.confirmed
    }
    if (!current() || db.updatePending) return
    if (changed) await db.refresh()
    if (!current() || db.updatePending) return
    if (pause.value) {
      message.value = "Paused. Open this review again to continue from the last saved match."
      return
    }
    if (locals.value) return
    if (pages.value.ready) {
      phase.value = "saving"
      await pages.value?.apply()
      if (current()) await db.refresh()
    }
  })
}
async function recover(approval:string) {
  if (!/^[a-f0-9]{64}$/i.test(approval)) return
  await run("recover", async () => {
    const result = await action<{restored:boolean;copies:number}>("desktop_page_review", {
      mode:"recover-page", approval
    })
    if (!current()) return
    if (!result.restored) throw Error("The link changed. Review the current page before trying again.")
    message.value = "Restored the original local link for " + copyCount(result.copies) + ". The online page is unchanged."
    await reload()
  })
}
async function undo() {
  const receipt = review.value?.undoReceipt
  if (!receipt || !confirmUndo.value) return
  await run("undo", async () => {
    const result = await action<Undo>("desktop_link_safe", { mode: "undo", receipt })
    if (!current()) return
    message.value = "Undid local matches for " + copyCount(result.undone) + "." +
      (result.protected ? " Kept " + copyCount(result.protected) + " that changed after review." : "") +
      (result.cancelled ? " Cancelled remaining checks." : "")
    await reload()
  })
}
</script>

<template>
  <button :disabled="blocked" @click="preview($event)">Check and link safe matches</button>
  <Teleport to="body">
    <dialog ref="dialog" aria-labelledby="safe-matches-title" @cancel="close">
      <header>
        <h2 id="safe-matches-title">Check and link safe matches</h2>
        <button :disabled="working || pages?.busy" @click="close()">Close</button>
      </header>
      <p>Check saved F95 suggestions across the whole library. Each match must agree with the
        installed files and current account evidence. Ambiguous games stay for review.</p>
      <p v-if="phase === 'preview'" role="status">Checking the current library…</p>
      <template v-if="review">
        <h3>Local F95 links</h3>
        <p v-if="review.receipt" role="status">
          Linked {{ copyCount(review.confirmed || 0) }} · {{ review.pending }} {{ review.pending === 1 ? 'game' : 'games' }} remaining ·
          {{ review.held }} for review
        </p>
        <p v-else-if="!review.count">No new suggestions have enough evidence to check.</p>
        <details v-if="review.count">
          <summary>{{ review.count }} {{ review.count === 1 ? 'game' : 'games' }} · {{ copyCount(review.copies) }}</summary>
          <ul>
            <li v-for="item in review.candidates" :key="item.thread">
              <strong>{{ item.title }}</strong> · F95 #{{ item.thread }}
              <span v-if="item.creator"> · {{ item.creator }}</span>
              <small>{{ copyCount(item.installations.length) }} · {{ item.installations[0]?.basis }}</small>
              <small v-if="item.state">{{ item.state === 'linked' ? 'Linked' : item.state === 'pending'
                ? 'Waiting to check' : item.reason || 'Needs review' }}</small>
            </li>
          </ul>
        </details>
        <details v-if="review.holds?.length">
          <summary>Held for review ({{ review.holds.length }})</summary>
          <ul>
            <li v-for="item in review.holds" :key="item.thread">
              <strong>{{ item.title }}</strong> · F95 #{{ item.thread }}
              <small>{{ item.reason }}</small>
            </li>
          </ul>
        </details>
        <p v-if="review.undoReceipt && !working">
          <button v-if="!confirmUndo" :disabled="blocked" @click="confirmUndo = true">
            {{ review.undoCount ? 'Undo local links (' + review.undoCount + ')' : 'Cancel remaining checks' }}
          </button>
          <template v-else>
            Cancel remaining checks and undo only unchanged local links from this review?
            Undo holds those matches for manual review. Account pages and files stay as they are.
            <button :disabled="blocked" @click="undo">Confirm</button>
            <button @click="confirmUndo = false">Keep links</button>
          </template>
        </p>
      </template>
      <PageReview ref="pages" :disabled="working || confirmUndo || !review" @error="fail" @recover="recover" />
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-if="message" role="status">{{ message }}</p>
      <footer>
        <button v-if="phase === 'checking'" :disabled="pause" @click="requestPause">
          {{ pause ? "Pausing…" : "Pause after this game" }}
        </button>
        <button v-else :disabled="working || blocked" @click="preview()">Refresh preview</button>
        <button class="primary" :disabled="!canApply" @click="apply">
          {{ phase === "saving" ? "Updating pages…" : phase === "checking" ? "Checking matches…" :
             phase === "undo" ? "Undoing…" : phase === "recover" ? "Restoring link…" : review?.pending ? "Resume checks" :
             holdOnly ? "Keep pages on hold" :
             locals ? "Check and link safe matches" : "Apply selected page updates" }}
        </button>
      </footer>
    </dialog>
  </Teleport>
</template>

<style scoped>
dialog {
  width: min(700px, calc(100vw - 36px));
  max-height: calc(100vh - 36px);
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 20px 22px 0;
  color: var(--foreground);
  background: var(--panel);
}
dialog::backdrop { background: var(--shadow); }
header, footer { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
header { justify-content: space-between; }
h2, h3 { margin: 0; }
h3 { margin-top: 18px; font-size: 16px; }
details { margin: 10px 0; }
summary, [role="alert"] { color: var(--accent); }
ul { max-height: 28vh; overflow: auto; list-style: none; padding: 0; }
li { padding: 7px 0; border-top: 1px solid var(--line); overflow-wrap: anywhere; }
small { display: block; color: var(--muted); }
footer { position: sticky; bottom: 0; justify-content: end; padding: 14px 0; background: var(--panel); }
</style>
