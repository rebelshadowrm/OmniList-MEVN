<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from "vue";
import { invoke } from "@tauri-apps/api/core";
import F95Account from "./F95Account.vue";
import { confirmedThread as linked } from "./externalMatches";
import { canLookUp, cluesFor, confirmationEffect, lookupDisclosure, lookupThread, previewThread, reviewScope, sameListing, sourceLabel, undoEffect, type RankedCopy, type Thread, type ThreadPreview } from "./f95Review";
import { f95ConnectionErrors, f95Reasons as reasons, action, displayPath, useLibrary, type Entry } from "./library";

interface FileIdentity {
  title: string | null;
  source: string | null;
  creator: string | null;
  hints: string[];
  conflictingTitles: string[];
}
interface Query { term: string; field: string; pages: number; results: number; limited: boolean }
interface Copy extends RankedCopy {
  media: string;
  path: string;
  title: string;
  version: string | null;
  engine: string | null;
  fileIdentity: FileIdentity | null;
  thread: Thread | null;
  savedThread: string | null;
  recordedChoices: string[];
  reason: string;
  candidates: Thread[];
  queries: Query[];
  failure: string | null;
}
interface Job {
  active: boolean;
  state: string;
  total: number;
  completed: number;
  failure: string | null;
  retryAt: number;
  scanWarnings: number;
  coversOnly: boolean;
  coversSaved: number;
  catalogueThreads: number;
}

const routes: Record<string, string> = {
  search: "Title", creator: "Creator", first_words: "First words", keyword: "Distinctive word", variant: "Alternate title",
  forum: "Forum title search", catalogue: "Local catalogue", thread: "Thread evidence",
};

const props = defineProps<{ media?: string; installation?: string; candidate?: Thread }>();
const emit = defineEmits<{ select: [media: string, installation: string] }>();
const db = useLibrary();
const result = shallowRef<{ rows: Copy[] }>();
const scope = computed<Set<string>>(previous => {
  if (!props.media) return previous?.size === 0 ? previous : new Set();
  const ids = reviewScope(props.media,db.media);
  return previous && ids.size === previous.size && [...ids].every(id => previous.has(id)) ? previous : ids;
});
// A partial sync replaces only the changed entries. Skip unrelated refreshes.
const entries = computed<Map<string,Entry>>(previous => {
  const copies = new Map<string,Entry>();
  if (scope.value.size) for (const entry of db.entries) {
    if (scope.value.has(entry.media)) copies.set(entry.id,entry);
  }
  return previous && previous.size === copies.size && [...copies].every(([id,entry]) => previous.get(id) === entry)
    ? previous : copies;
});
const connection = ref<{ enabled: boolean; job: Job | null }>();
const job = computed(() => connection.value?.job);
const displayed = ref(60);
const loading = ref(false);
const starting = ref(false);
const error = ref("");
const reviewing = shallowRef<Copy>();
const reference = ref("");
const preview = shallowRef<ThreadPreview>();
const titleExpired = ref(false);
watch(preview, (value, _, cleanup) => {
  titleExpired.value = false;
  if (!value?.expiresAt) return;
  const timer = setTimeout(() => { titleExpired.value = true; }, Math.max(0,value.expiresAt * 1000 - Date.now()));
  cleanup(() => clearTimeout(timer));
});
const previewPanel = ref<HTMLElement[]>([]);
const checking = ref(false);
const time = ref(Date.now());
let request = 0, reviewRequest = 0;
let pendingCandidate: Thread | undefined;
let writing = false;
let interval: ReturnType<typeof setInterval>;
let alive = false;

const failures: Record<string, string> = {
  rate_limited: "F95 asked Desktop to wait before searching again.",
  access_denied: "F95 denied this request.",
  parser_failure: "The F95 search response format was unexpected.",
  provider_http_error: "F95 returned a server error.",
  provider_error: "F95 reported a search error.",
  request_interrupted: "The browser search was interrupted.",
  cancelled: "Search paused.",
  connector_failed: "The local F95 connector stopped unexpectedly.",
  desktop_error: "Desktop could not finish saving the lookup.",
};
const phases: Record<string, string> = {
  scanning: "Reading game identities from installed files…",
  preparing: "Checking package files and preparing searches…",
  checking_browser: "Checking for OmniList Browser…",
  detecting_browser: "Checking your default browser for the extension…",
  waiting_for_browser: "Choose how to sign in in your default browser.",
  checking_session: "Checking the F95 sign-in on this PC…",
  waiting_for_signin: "Finish signing in inside OmniList.",
  confirming_member: "Confirm your F95 member number in the Desktop dialog.",
  searching: "Searching F95 and saving work links…",
  fetching_covers: "Fetching creator-selected F95 covers…",
  stopping: "Pausing after the current operation…",
  paused: "Lookup paused. Completed decisions are saved.",
  finished: "Lookup finished.",
};

async function load() {
  const current = ++request;
  if (!alive || !scope.value.size) return;
  const generation = db.accountGeneration;
  const selected = scope.value;
  const active = () => current === request && alive && generation === db.accountGeneration && selected === scope.value;
  loading.value = true;
  try {
    const loaded = await action<{ rows: Copy[] }>("f95_discovery",{media:[...selected]});
    if (!active()) return;
    result.value = { rows:loaded.rows.filter(copy => selected.has(copy.media)) };
    const choice = pendingCandidate;
    pendingCandidate = undefined;
    if (choice) {
      const copy = result.value.rows.find(row => row.installation === props.installation);
      if (copy && editable(copy) && sameListing(choice, lookup(copy,choice.id))) {
        void inspect(copy,choice.id,choice);
      } else {
        error.value = "The selected listing changed. Review the current suggestions.";
      }
    }
  } catch (e) {
    if (active()) error.value = String(e);
  } finally {
    if (current === request) loading.value = false;
  }
}

let polling = false;
async function update() {
  if (polling) return;
  const generation = db.accountGeneration;
  polling = true;
  try {
    time.value = Date.now();
    const previous = connection.value?.job;
    const current = await invoke<{ enabled: boolean; job: Job | null }>("f95_status", { generation });
    if (!alive || generation !== db.accountGeneration) return;
    connection.value = current;
    if (previous?.active && !current.job?.active) await db.refresh();
  } catch (e) {
    if (alive) error.value = String(e);
  } finally {
    polling = false;
  }
}

async function run(scan: boolean, retry = false, coversOnly = false) {
  if (starting.value || job.value?.active || !db.f95?.memberId) return;
  const generation = db.accountGeneration;
  error.value = "";
  starting.value = true;
  try {
    await invoke("f95_start", { generation, scan, retry, coversOnly, watched: false });
    if (generation === db.accountGeneration) {
      const result = await invoke<{job?: Job}>("f95_status", { generation });
      if (generation !== db.accountGeneration) return;
      db.f95Problem(result.job?.failure, result.job?.retryAt);
      if (!coversOnly && result.job?.completed && result.job.state !== "paused")
        await db.linkInstalled(false, false);
    }
  } catch (e) {
    if (alive && generation === db.accountGeneration) error.value = String(e);
  } finally {
    starting.value = false;
    if (generation === db.accountGeneration) {
      if (alive) await update();
      await db.refresh().catch(e => { if (alive) error.value = String(e); });
    }
  }
}

async function stop() {
  try { await invoke("f95_stop", { generation: db.accountGeneration }); }
  catch (e) { error.value = String(e); }
  await update();
}

async function openThread(id: string) {
  try { await invoke("f95_open_thread", { id }); }
  catch (e) { error.value = String(e); }
}

function review(copy?: Copy, id = "") {
  reviewRequest++;
  checking.value = false;
  error.value = "";
  reviewing.value = copy;
  reference.value = id;
  preview.value = undefined;
}
function editable(copy: Copy) {
  return !linked(copy) && copy.fileIdentity && !copy.recordedChoices.length;
}
function lookup(copy: Copy, id: string) {
  return copy.thread?.id === id ? copy.thread : copy.candidates.find(row => row.id === id);
}
function unchanged(copy: Copy, answer: ThreadPreview) {
  const original = reviewing.value;
  if (!original || original.installation !== copy.installation || original.evidence !== copy.evidence ||
    original.version !== copy.version || original.media !== copy.media || !editable(copy)) return false;
  const before = lookup(original, answer.thread.id), now = lookup(copy, answer.thread.id);
  return (!before && !now) || sameListing(before, now);
}
async function inspect(copy: Copy, id = reference.value, choice?: Thread) {
  if (!id || db.updatePending || db.busy) return;
  review(copy,choice ? "" : id);
  const generation = db.accountGeneration, current = reviewRequest;
  const active = () => alive && generation === db.accountGeneration && current === reviewRequest && !db.updatePending;
  checking.value = true;
  try {
    const answer = await previewThread(copy.installation, copy.evidence, id);
    if (!active()) return;
    if (choice && (!answer.fromSearch || !sameListing(choice,answer.thread))) {
      review();
      error.value = "The selected listing changed. Review the current suggestions.";
      await load();
      return;
    }
    preview.value = answer;
  } catch (e) {
    if (active()) {
      if (choice) review();
      error.value = String(e);
    }
  } finally {
    if (current === reviewRequest) checking.value = false;
  }
}
async function checkTitle(copy: Copy) {
  const seen = preview.value;
  if (!seen || !canLookUp(seen) || !unchanged(copy,seen) || busy.value || db.busy || loading.value || checking.value) return;
  const generation = db.accountGeneration, current = reviewRequest;
  const active = () => alive && generation === db.accountGeneration && current === reviewRequest &&
    !db.updatePending && preview.value === seen;
  checking.value = true;
  error.value = "";
  try {
    const answer = await lookupThread(copy.installation,copy.evidence,seen);
    if (active()) preview.value = answer;
  } catch (e) {
    if (active()) error.value = String(e);
  } finally {
    if (current === reviewRequest) checking.value = false;
  }
}
async function choose(copy: Copy, mode: "confirm" | "undo") {
  const seen = preview.value;
  const id = mode === "confirm" ? seen?.thread.id : copy.thread?.id;
  if (!id || checking.value || busy.value || db.busy || loading.value ||
      (mode === "confirm" && (!seen || titleExpired.value || !unchanged(copy,seen)))) return;
  const generation = db.accountGeneration;
  const enrich = mode === "confirm" && !seen?.byId && seen?.fromSearch && seen.canEnrich;
  writing = db.busy = true;
  error.value = "";
  try {
    await action("f95_review_thread", {
      installation: copy.installation, evidence: copy.evidence, reference: id, mode,
      ...(mode === "confirm" ? {reviewToken:seen!.reviewToken} : {}),
    });
    if (generation !== db.accountGeneration) return;
    review();
    db.message = mode === "undo" ? "Local confirmation removed. This match won’t be chosen automatically." :
      enrich ? "Thread confirmed. Checking the account link." : "Thread confirmed on this PC.";
    await db.refresh(false,[copy.media]);
    if (generation !== db.accountGeneration) return;
    await load();
    if (enrich && generation === db.accountGeneration) void db.linkInstalled(false,false);
  } catch (e) {
    if (generation !== db.accountGeneration) return;
    review();
    error.value = String(e);
    await load();
  } finally {
    writing = false;
    if (generation === db.accountGeneration) db.busy = false;
  }
}

function candidatesFor(copy: Copy) {
  return copy.rankedCandidates ?? entries.value.get(copy.installation)?.f95Candidates;
}
const alternatives = computed(() => {
  const sorted = new Map<string,Thread[]>();
  for (const copy of result.value?.rows || []) {
    const ranked = candidatesFor(copy) || [];
    const rank = (row: Thread) => {
      const index = ranked.findIndex(item => sameListing(item,row));
      return index === -1 ? ranked.length : index;
    };
    sorted.set(copy.installation, copy.candidates.filter(c => c.id !== copy.thread?.id && c.id !== copy.savedThread)
      .sort((a,b) => rank(a) - rank(b)));
  }
  return sorted;
});
const canRetry = computed(() => db.media.some(game => game.installed && game.f95Lookup !== "known" && game.f95Lookup !== "no-title"));
const cooldown = computed(() => Math.max(0, Math.ceil((job.value?.retryAt ?? 0) - time.value / 1000)));
const busy = computed(() => db.updatePending || starting.value || job.value?.active);
const groups = computed(() => {
  const matches = new Map<string, { key: string; title: string; thread: string | undefined | null; copies: Copy[] }>();
  for (const copy of result.value?.rows ?? []) {
    if (!scope.value.has(copy.media)) continue;
    const thread = linked(copy);
    const key = thread ? `thread:${thread}` : copy.installation;
    const work = matches.get(key);
    if (work) work.copies.push(copy);
    else matches.set(key, { key, title: copy.thread?.title || copy.title, thread, copies: [copy] });
  }
  const priority = (copy: Copy) => copy.installation === props.installation ? 0 : linked(copy) ? 2 : 1;
  for (const match of matches.values()) match.copies.sort((a,b) => priority(a) - priority(b));
  return [...matches.values()].sort((a,b) => priority(a.copies[0]) - priority(b.copies[0]) ||
    a.title.localeCompare(b.title));
});

watch(preview, value => { if (value) previewPanel.value[0]?.focus(); }, {flush:"post"});
watch([entries,scope], () => { if (!writing && scope.value.size) void load(); });
watch([() => db.accountGeneration, () => props.media, () => props.installation, () => props.candidate], () => {
  review();
  result.value = undefined;
  connection.value = undefined;
  pendingCandidate = props.candidate;
  if (props.media) void load();
  else void update();
});
watch(() => db.updatePending, paused => { if (paused) review(); });
onMounted(() => {
  alive = true;
  pendingCandidate = props.candidate;
  if (props.media) void load();
  else {
    void update();
    interval = setInterval(update, 1800);
  }
});
onUnmounted(() => {
  alive = false;
  reviewRequest++;
  clearInterval(interval);
});
</script>

<template>
  <section class="panel f95-review" aria-labelledby="f95-discovery-title">
    <h2 id="f95-discovery-title">{{ media ? 'Review F95 match' : 'F95 connection' }}</h2>
    <p v-if="media">Compare the game, developer and edition before confirming a match.</p>
    <F95Account v-else />
    <div v-if="!media && connection?.enabled" class="discovery-controls">
      <template v-if="db.f95?.memberId && !db.needsF95SignIn && !db.pairingF95">
      <button class="primary" :disabled="busy || db.linking || cooldown > 0" @click="db.linkInstalled()">Scan installed games</button>
      <button :disabled="!connection?.enabled || busy || cooldown > 0" @click="run(false, false, true)">Get F95 covers</button>
      <button v-if="busy" :disabled="job?.state === 'stopping'" @click="stop">Pause lookup</button>
      <button v-else-if="job?.state === 'paused' || job?.state === 'blocked'" :disabled="!connection?.enabled || cooldown > 0" @click="run(false, false, job.coversOnly)">Resume lookup</button>
      <button v-if="canRetry && !busy" :disabled="!connection?.enabled || cooldown > 0" @click="run(false, true)" title="Retry unresolved titles, including a forum title search for games without a candidate.">Search unresolved again</button>
      </template>
    </div>
    <p v-if="!media && connection && !connection.enabled">This build has live forum searches and covers turned off.</p>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="media && loading && !result" role="status">Loading matches…</p>
    <p v-if="job && !media && !db.pairingF95 && !db.f95Message && (job.active || job.total || job.failure)" role="status">
      {{ job.failure ? f95ConnectionErrors[job.failure] ?? failures[job.failure] ?? job.failure : job.coversOnly && job.state === "finished" ? "F95 cover check finished." : phases[job.state] }}
      <template v-if="job.total"> {{ job.completed }} of {{ job.total }} {{ job.coversOnly ? 'linked threads' : 'queued installations' }} checked.</template>
      <template v-if="job.coversOnly || job.coversSaved"> {{ job.coversSaved }} F95 covers saved.</template>
      <template v-if="job.catalogueThreads"> {{ job.catalogueThreads }} threads in this profile's local catalogue.</template>
      <template v-if="job.scanWarnings"> {{ job.scanWarnings }} scan warnings. Check Library directories for unavailable roots.</template>
      <template v-if="cooldown"> Resume in {{ cooldown }} seconds.</template>
    </p>
    <template v-if="media && result">
      <p v-if="!groups.length && !loading">No installations in this view.</p>
      <details v-for="work in groups.slice(0, displayed)" :key="work.key" class="discovery-work" :open="true">
        <summary><strong>{{ work.title }}</strong><small v-if="work.thread">F95 #{{ work.thread }} · {{ work.copies.length }} {{ work.copies.length === 1 ? 'installation' : 'installations' }}</small></summary>
        <button v-if="work.thread" @click="openThread(work.thread)">Open F95 thread</button>
        <div v-for="copy in work.copies" :key="copy.installation" class="discovery-copy">
          <div class="discovery-controls">
            <span>{{ copy.version || 'Version unknown' }}<template v-if="copy.engine"> · {{ copy.engine }}</template></span>
            <button @click="emit('select', copy.media, copy.installation)">Installation details</button>
          </div>
          <small class="discovery-path">{{ displayPath(copy.path) }}</small>
          <p>{{ reasons[copy.reason] ?? copy.reason }}</p>
          <p v-if="copy.fileIdentity?.title || copy.fileIdentity?.creator"><strong>Game files</strong> · {{ [copy.fileIdentity.title,copy.fileIdentity.creator].filter(Boolean).join(" · ") }}</p>
          <div v-if="!linked(copy) && copy.thread" class="discovery-controls">
            <div class="listing">
              <strong>Suggested listing</strong> · {{ copy.thread.title }} · {{ copy.thread.creator || "Developer unknown" }}
              <small>{{ cluesFor(copy.thread,candidatesFor(copy)) }}</small>
            </div>
            <button @click="openThread(copy.thread.id)">F95 #{{ copy.thread.id }} ↗</button>
            <button v-if="editable(copy) && (reviewing?.installation !== copy.installation || preview?.thread.id !== copy.thread.id)"
              :disabled="db.updatePending || db.busy || checking" @click="inspect(copy, copy.thread.id, copy.thread)">Review suggestion</button>
          </div>
          <p v-if="copy.failure">{{ failures[copy.failure] ?? copy.failure }}</p>
          <div v-if="copy.reason === 'confirmed_thread' && copy.thread" class="discovery-controls">
            <button :disabled="busy || db.busy || loading || checking" @click="choose(copy, 'undo')">Undo confirmation</button>
            <small class="listing">{{ undoEffect }}</small>
          </div>
          <template v-if="editable(copy)">
            <button v-if="reviewing?.installation !== copy.installation" :disabled="db.updatePending || db.busy || checking"
              @click="review(copy)">Link thread by URL or ID</button>
            <div v-else ref="previewPanel" class="record" tabindex="-1">
              <p v-if="checking" role="status">Checking this thread…</p>
              <form v-else-if="!preview" class="discovery-controls" @submit.prevent="inspect(copy)">
                <label>F95 thread URL or ID <input v-model.trim="reference" maxlength="2048" required /></label>
                <button :disabled="db.updatePending || db.busy || !reference">Preview thread</button>
              </form>
              <template v-else>
                <button @click="openThread(preview.thread.id)">Open F95 #{{ preview.thread.id }}</button>
                <p v-if="preview.fromSearch || preview.byId" class="listing">
                  <strong>{{ preview.thread.title }} · {{ preview.thread.creator || "Developer unknown" }}</strong>
                  <small>{{ sourceLabel(preview) }}</small>
                  <small v-if="preview.fromSearch && unchanged(copy,preview)">{{ cluesFor(preview.thread,candidatesFor(copy),true) }}</small>
                </p>
                <p v-else>Unverified number. Open the thread to check the game and edition.</p>
                <div v-if="canLookUp(preview) && unchanged(copy,preview)" class="discovery-controls">
                  <button :disabled="busy || db.busy || loading" @click="checkTitle(copy)">Look up title</button>
                  <small>{{ lookupDisclosure }}</small>
                </div>
                <p v-if="titleExpired" role="alert">This title check expired. Cancel and look up the title again.</p>
                <p v-else-if="!unchanged(copy,preview)" role="alert">The listing or installation changed. Cancel and preview it again.</p>
                <p v-else>{{ confirmationEffect(preview) }}</p>
                <button :disabled="busy || db.busy || loading || titleExpired || !unchanged(copy,preview)"
                  @click="choose(copy, 'confirm')">Confirm work link</button>
              </template>
              <button :disabled="db.busy" @click="review()">Cancel</button>
            </div>
          </template>
          <ul v-if="copy.fileIdentity?.conflictingTitles.length">
            <li v-for="title in copy.fileIdentity.conflictingTitles" :key="title">{{ title }}</li>
          </ul>
          <ul v-if="copy.reason === 'conflicting_recorded_links'" aria-label="Existing F95 threads">
            <li v-for="id in copy.recordedChoices" :key="id"><button @click="openThread(id)">F95 #{{ id }}</button></li>
          </ul>
          <details v-if="alternatives.get(copy.installation)?.length" :open="!linked(copy)">
            <summary>Compare other listings ({{ alternatives.get(copy.installation)?.length }})</summary>
            <ul aria-label="Returned F95 threads">
              <li v-for="candidate in alternatives.get(copy.installation)" :key="candidate.id" class="discovery-controls">
                <div class="listing">
                  {{ candidate.title }} · {{ candidate.creator || "Developer unknown" }}
                  <small>{{ cluesFor(candidate,candidatesFor(copy)) }}</small>
                </div>
                <button @click="openThread(candidate.id)">F95 #{{ candidate.id }} ↗</button>
                <button v-if="editable(copy)" :disabled="db.updatePending || db.busy || checking ||
                  (reviewing?.installation === copy.installation && preview?.thread.id === candidate.id && unchanged(copy,preview))"
                  @click="inspect(copy,candidate.id,candidate)">Preview #{{ candidate.id }}</button>
              </li>
            </ul>
          </details>
          <details v-if="copy.queries.length">
            <summary>Search details</summary>
            <ul v-if="copy.queries.length">
              <li v-for="attempt in copy.queries" :key="attempt.field + attempt.term">
                {{ routes[attempt.field] ?? attempt.field }} "{{ attempt.term }}" · {{ attempt.field === "catalogue" ? "offline" : attempt.pages + (attempt.pages === 1 ? " page" : " pages") }} · {{ attempt.results }} returned
                <template v-if="attempt.limited"> · Page limit reached</template>
              </li>
            </ul>
          </details>
        </div>
      </details>
      <button v-if="groups.length > displayed" @click="displayed += 60">Show more</button>
    </template>
  </section>
</template>

<style scoped>
.discovery-controls { display: flex; flex-wrap: wrap; align-items: center; gap: .75rem; margin-block: .65rem; }
.discovery-work { border-top: 1px solid var(--border); padding-block: .7rem; }
.discovery-work summary { cursor: pointer; }
.discovery-work summary small { margin-inline-start: .75rem; }
.discovery-copy { padding: .2rem 0 .65rem 1rem; }
.discovery-copy + .discovery-copy { border-top: 1px solid var(--border); }
.discovery-copy p { margin: .35rem 0; }
.discovery-path { overflow-wrap: anywhere; }
.listing { flex: 1 1 15rem; overflow-wrap: anywhere; }
.listing small { display: block; }
.listing small:empty { display: none; }
.discovery-copy ul { padding-inline-start: 1rem; }
</style>
