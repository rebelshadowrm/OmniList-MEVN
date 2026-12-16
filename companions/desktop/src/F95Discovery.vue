<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { action, displayPath, useLibrary } from "./library";

interface Thread { id: string; title: string; creator: string }
interface FileIdentity {
  title: string | null;
  source: string | null;
  creator: string | null;
  hints: string[];
  conflictingTitles: string[];
}
interface Query { term: string; field: string; pages: number; results: number; limited: boolean }
interface Copy {
  installation: string;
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
}

const emit = defineEmits<{ select: [media: string, installation: string] }>();
const db = useLibrary();
const result = ref<{ rows: Copy[] }>();
const connection = ref<{ enabled: boolean; job: Job | null }>();
const job = computed(() => connection.value?.job);
const browser = ref(localStorage.getItem("f95Browser") === "edge" ? "edge" : "vivaldi");
const filter = ref("unlinked");
const query = ref("");
const displayed = ref(60);
const loading = ref(false);
const starting = ref(false);
const error = ref("");
const time = ref(Date.now());
let request = 0;
let interval: ReturnType<typeof setInterval>;
let alive = false;

const reasons: Record<string, string> = {
  file_title_match: "Package files identify this F95 work",
  filename_match: "Launcher or folder evidence identifies this F95 work",
  bundled_thread: "The installed package contains this F95 thread URL",
  no_title_candidate: "The searches found no plausible thread for this title",
  missing_file_title: "Package files and fallback labels did not provide a usable search title",
  conflicting_file_titles: "Package files declare different game titles",
  conflicting_bundled_threads: "The package points to multiple F95 threads",
  competing_threads: "Several F95 threads fit the title evidence",
  conflicting_tie_evidence: "Title, creator or edition clues point to different threads",
  different_named_part: "The returned threads name a different part or edition",
  scan_required: "Scan the installation to read file identity evidence",
  not_searched: "This installation is waiting for a lookup",
  changed_since_lookup: "The installation's identity changed since the last lookup",
  search_limited: "A title query hit the search page limit. The available results could not establish a unique match.",
  lookup_incomplete: "The provider lookup ended before it could finish",
  recorded_link: "F95 link already recorded in this library",
  conflicting_recorded_links: "This library already has multiple F95 links for the work",
};
const failures: Record<string, string> = {
  login_required: "The F95 session expired. Resume and sign in in the dedicated browser.",
  signin_pending: "Sign-in timed out. Resume when you can complete it.",
  signin_window_closed: "The dedicated browser was closed. Resume to reopen it.",
  site_challenge: "F95 requires a site check. Resume and complete it in the dedicated browser.",
  rate_limited: "F95 asked Desktop to wait before searching again.",
  access_denied: "F95 denied this request.",
  site_navigation_failed: "The browser could not reach the F95 login page.",
  browser_start_failed: "The dedicated browser could not start. Try selecting the other browser.",
  vivaldi_not_installed: "Vivaldi is unavailable. Select Microsoft Edge to continue.",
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
  opening_browser: "Opening the dedicated F95 browser…",
  waiting_for_signin: "Sign in at f95zone.to in the dedicated browser and complete any site prompts.",
  searching: "Searching F95 and saving work links…",
  fetching_covers: "Fetching creator-selected F95 covers…",
  stopping: "Pausing after the current operation…",
  paused: "Lookup paused. Completed decisions are saved.",
  finished: "Lookup finished.",
};

async function load() {
  const current = ++request;
  loading.value = true;
  try {
    const loaded = await action<{ rows: Copy[] }>("f95_discovery");
    if (current === request && alive) result.value = loaded;
  } catch (e) {
    if (current === request && alive) error.value = String(e);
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
    if (current.job?.completed !== previous?.completed || current.job?.active !== previous?.active) {
      await load();
      if (previous?.active && !current.job?.active) await db.refresh();
    }
  } catch (e) {
    if (alive) error.value = String(e);
  } finally {
    polling = false;
  }
}

async function run(scan: boolean, retry = false, coversOnly = false) {
  if (starting.value || job.value?.active) return;
  const generation = db.accountGeneration;
  error.value = "";
  starting.value = true;
  try {
    await invoke("f95_start", { generation, browser: browser.value, scan, retry, coversOnly });
  } catch (e) {
    if (alive && generation === db.accountGeneration) error.value = String(e);
  } finally {
    starting.value = false;
    if (generation === db.accountGeneration) {
      if (alive) {
        await update();
        await load();
      }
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

const linked = (copy: Copy) => copy.savedThread || copy.thread?.id;
const count = computed(() => result.value?.rows.filter(linked).length ?? 0);
const canRetry = computed(() => result.value?.rows.some(copy => !linked(copy) && copy.queries.length > 0));
const cooldown = computed(() => Math.max(0, Math.ceil((job.value?.retryAt ?? 0) - time.value / 1000)));
const busy = computed(() => starting.value || job.value?.active);
const groups = computed(() => {
  const term = query.value.trim().toLocaleLowerCase();
  const matches = new Map<string, { key: string; title: string; thread: string | undefined | null; copies: Copy[] }>();
  for (const copy of result.value?.rows ?? []) {
    const thread = linked(copy);
    if (filter.value === "unlinked" && thread || filter.value === "linked" && !thread) continue;
    if (term && ![copy.title, copy.version, copy.path, thread, copy.fileIdentity?.creator]
        .some(text => text?.toLocaleLowerCase().includes(term))) continue;
    const key = thread ? `thread:${thread}` : copy.installation;
    const work = matches.get(key);
    if (work) work.copies.push(copy);
    else matches.set(key, { key, title: copy.thread?.title || copy.title, thread, copies: [copy] });
  }
  return [...matches.values()].sort((a, b) => a.title.localeCompare(b.title));
});

watch(browser, value => localStorage.setItem("f95Browser", value));
watch([filter, query], () => { displayed.value = 60; });
watch(() => db.entries, () => { if (!job.value?.active) void load(); });
watch(() => db.accountGeneration, () => {
  result.value = undefined;
  connection.value = undefined;
  void load();
  void update();
});
onMounted(() => {
  alive = true;
  void load();
  void update();
  interval = setInterval(update, 1800);
});
onUnmounted(() => {
  alive = false;
  clearInterval(interval);
});
</script>

<template>
  <section class="panel f95-review" aria-labelledby="f95-discovery-title">
    <h2 id="f95-discovery-title">F95 discovery</h2>
    <p>Scan installed game files and link matching F95 work threads. Each copy keeps its own version, saves, and play history.</p>
    <div class="discovery-controls">
      <label>F95 sign-in browser
        <select v-model="browser" :disabled="busy">
          <option value="vivaldi">Vivaldi</option>
          <option value="edge">Microsoft Edge</option>
        </select>
      </label>
      <button class="primary" :disabled="!connection?.enabled || busy || cooldown > 0" @click="run(true)">Scan and link</button>
      <button :disabled="!connection?.enabled || busy || cooldown > 0" @click="run(false, false, true)">Get F95 covers</button>
      <button v-if="busy" :disabled="job?.state === 'stopping'" @click="stop">Pause lookup</button>
      <button v-else-if="job?.state === 'paused' || job?.state === 'blocked'" :disabled="!connection?.enabled || cooldown > 0" @click="run(false, false, job.coversOnly)">Resume lookup</button>
      <button v-if="canRetry && !busy" :disabled="!connection?.enabled || cooldown > 0" @click="run(false, true)">Search unresolved again</button>
    </div>
    <p v-if="connection && !connection.enabled">F95 discovery is unavailable in this build.</p>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="job" role="status">
      {{ job.failure ? failures[job.failure] ?? job.failure : job.coversOnly && job.state === "finished" ? "F95 cover check finished." : phases[job.state] }}
      <template v-if="job.total"> {{ job.completed }} of {{ job.total }} {{ job.coversOnly ? 'linked threads' : 'queued installations' }} checked.</template>
      <template v-if="job.coversOnly || job.coversSaved"> {{ job.coversSaved }} F95 covers saved.</template>
      <template v-if="job.scanWarnings"> {{ job.scanWarnings }} scan warnings. Check Library directories for unavailable roots.</template>
      <template v-if="cooldown"> Resume in {{ cooldown }} seconds.</template>
    </p>
    <template v-if="result">
      <p role="status">{{ count }} installations with a work link · {{ result.rows.length - count }} unlinked</p>
      <div class="discovery-controls">
        <label>Show <select v-model="filter"><option value="unlinked">Unlinked</option><option value="linked">Work links</option><option value="all">All installations</option></select></label>
        <label>Find an installation <input v-model="query" type="search" /></label>
      </div>
      <p v-if="!groups.length && !loading">No installations in this view.</p>
      <details v-for="work in groups.slice(0, displayed)" :key="work.key" class="discovery-work" :open="!work.thread">
        <summary><strong>{{ work.title }}</strong><small v-if="work.thread">F95 #{{ work.thread }} · {{ work.copies.length }} {{ work.copies.length === 1 ? 'installation' : 'installations' }}</small></summary>
        <button v-if="work.thread" @click="openThread(work.thread)">Open F95 thread</button>
        <div v-for="copy in work.copies" :key="copy.installation" class="discovery-copy">
          <div class="discovery-controls">
            <span>{{ copy.version || 'Version unknown' }}<template v-if="copy.engine"> · {{ copy.engine }}</template></span>
            <button @click="emit('select', copy.media, copy.installation)">Installation details</button>
          </div>
          <small class="discovery-path">{{ displayPath(copy.path) }}</small>
          <p>{{ reasons[copy.reason] ?? copy.reason }}<template v-if="copy.thread"> · Release tracking unverified</template></p>
          <small v-if="copy.fileIdentity?.source">{{ copy.fileIdentity.source }}<template v-if="copy.fileIdentity.creator"> · {{ copy.fileIdentity.creator }}</template></small>
          <p v-if="copy.failure">{{ failures[copy.failure] ?? copy.failure }}</p>
          <ul v-if="copy.fileIdentity?.conflictingTitles.length">
            <li v-for="title in copy.fileIdentity.conflictingTitles" :key="title">{{ title }}</li>
          </ul>
          <ul v-if="copy.reason === 'conflicting_recorded_links'" aria-label="Existing F95 threads">
            <li v-for="id in copy.recordedChoices" :key="id"><button @click="openThread(id)">F95 #{{ id }}</button></li>
          </ul>
          <details v-if="copy.queries.length || !copy.thread && copy.candidates.length">
            <summary>Search details</summary>
            <ul v-if="copy.queries.length">
              <li v-for="attempt in copy.queries" :key="attempt.field + attempt.term">
                {{ attempt.field === 'creator' ? 'Creator' : 'Title' }} "{{ attempt.term }}" · {{ attempt.pages }} pages · {{ attempt.results }} returned
                <template v-if="attempt.limited"> · Page limit reached</template>
              </li>
            </ul>
            <ul v-if="!copy.thread && copy.candidates.length" aria-label="Returned F95 threads">
              <li v-for="candidate in copy.candidates" :key="candidate.id">
                {{ candidate.title }}<template v-if="candidate.creator"> · {{ candidate.creator }}</template>
                <button @click="openThread(candidate.id)">F95 #{{ candidate.id }}</button>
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
</style>
