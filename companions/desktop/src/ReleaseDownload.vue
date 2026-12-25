<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { open } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { action, displayPath, type Directory, type Media, useLibrary } from "./library";

type Package = {
  source: string; sourceBytes: number; root: string; sha256: string;
  title: string; developer?: string; version: string; launcher?: string;
  namespace?: string; namespaceKnown: boolean; bundledThread: boolean;
  installation?: string; stagingBytes: number; availableBytes: number; canStage: boolean;
  update?: {from: string; version?: string; currentSaves: string[]};
  review: string; detectedLauncher?: string; detectedNamespace?: string; detectedVersion?: string;
};
type Download = {
  id: string; state: string; externalId: string; opened: string; expected?: string;
  operation?: string; installation?: string; media?: string;
  work: {title: string; url: string; sameTitle: boolean}; attachment?: Package;
};
type Review = {
  reviewDigest?: string; title: string; version?: string;
  canActivate?: boolean; currentSaves?: string[]; proposedSaves?: string[];
  saves?: string[]; coverage: string; destination?: string; to?: string; expectedSave?: string;
};
type Candidates = {files:{path:string;name:string;bytes:number}[];limited:boolean};

const props = defineProps<{ thread: string; expected?: string | null; game?: Media }>();
const emit = defineEmits<{ changed: [] }>();
const db = useLibrary();
const records = ref<Download[]>([]);
const waiting = computed(() => records.value.find(row => ["pending","attached","staging","ready"].includes(row.state)));
const past = computed(() => records.value.filter(row => !["pending","attached","staging","ready"].includes(row.state)));
const attachment = computed(() => waiting.value?.attachment);
const version = ref("");
const source = ref("");
const root = ref("");
const target = ref("");
const candidates = ref<Candidates>();
const chosen = ref("");
const ready = ref<Review>();
const accepted = ref(false);
const issue = ref("");
const destinations = ref<Directory[]>([]);
const copies = computed(() => db.entries.filter(e => e.media === props.game?.id && e.available && !e.embeddedIn));
const locked = computed(() => db.busy || db.syncing);
const bytes = (n:number) => n < 1048576 ? n.toLocaleString() + " bytes" :
  (n / 1048576).toLocaleString(undefined,{maximumFractionDigits:2}) + " MiB";

async function reload() {
  const thread = props.thread;
  const generation = db.accountGeneration;
  const data = await action<Download[]>("release_downloads", {external_id:thread});
  if (generation !== db.accountGeneration || thread !== props.thread) return;
  records.value = data;
  ready.value = undefined;
  accepted.value = false;
  issue.value = "";
  const pending = waiting.value;
  if (pending && ["pending","attached"].includes(pending.state)) {
    const storage = await action<{directories:Directory[]}>("storage");
    if (generation !== db.accountGeneration || thread !== props.thread) return;
    destinations.value = storage.directories.filter(d => d.available && d.role !== "backup" && d.moveDestination);
  }
  version.value = pending?.expected || props.expected || "";
  source.value = pending?.attachment?.source || "";
  root.value = pending?.attachment?.root || (destinations.value.length === 1 ? destinations.value[0].path : "");
  target.value = pending?.attachment ? pending.attachment.installation || "new" : copies.value.length ? "" : "new";
  if (pending?.state === "ready" && pending.operation) {
    ready.value = await action<Review>(pending.attachment?.installation ? "review" : "review_zip",
      {operation:pending.operation});
  }
}
watch(() => props.thread, () => {
  candidates.value = undefined;
  chosen.value = "";
  reload().catch(error => (issue.value = String(error)));
}, {immediate:true});

function run(task: () => Promise<string>) {
  db.run(async () => {
    issue.value = "";
    try { return await task(); }
    catch (error) { issue.value = String(error); return ""; }
  });
}
function begin(visit:boolean) {
  run(async () => {
    const row = waiting.value || await action<Download>("begin_release", {
      external_id:props.thread, expected:version.value || null,
    });
    await reload();
    emit("changed");
    if (visit) await invoke("open_interest_link",{id:row.externalId,url:row.work.url});
    return "Download recorded. Choose a mirror in your browser and attach the finished ZIP here.";
  });
}
async function choose(directory:boolean) {
  const generation = db.accountGeneration;
  try {
    const selected = await open(directory ? {directory:true} :
      {multiple:false,filters:[{name:"Game ZIP", extensions:["zip"]}]});
    if (generation !== db.accountGeneration || typeof selected !== "string") return;
    if (!directory) { source.value = selected; return; }
    const files = await action<Candidates>("release_files",{folder:selected});
    if (generation === db.accountGeneration) {
      candidates.value = files;
      chosen.value = "";
    }
  } catch (error) { issue.value = String(error); }
}
function attach() {
  run(async () => {
    if (!waiting.value || !target.value) return "";
    await action("attach_release", {pending:waiting.value.id,source:source.value,root:root.value,
      installation:target.value === "new" ? null : target.value});
    await reload();
    emit("changed");
    return "ZIP linked locally. Review the package identity before extraction.";
  });
}
function stage() {
  run(async () => {
    if (!waiting.value || !attachment.value) return "";
    await action("stage_release",{pending:waiting.value.id,review:attachment.value.review});
    await reload();
    emit("changed");
    return "Extracted for review. No game or save has been launched.";
  });
}
function install() {
  run(async () => {
    if (!accepted.value || !waiting.value?.operation || !ready.value) return "";
    const operation = waiting.value.operation;
    const update = !!attachment.value?.installation;
    if (update) await action("activate",{operation});
    else await action("install_zip",{operation,approved:true,review:ready.value.reviewDigest});
    await db.refresh();
    await reload();
    emit("changed");
    return update ? "Replacement active. Prior copy retained for rollback." : "Installed on this PC. Original ZIP retained.";
  });
}
function cancel() {
  run(async () => {
    if (!waiting.value) return "";
    await action("cancel_release",{pending:waiting.value.id});
    await reload();
    emit("changed");
    return "Download review closed. Existing files and extracted copies remain on disk.";
  });
}
const matchesPreview = computed(() => attachment.value?.source === source.value && attachment.value?.root === root.value &&
  (attachment.value?.installation || "new") === target.value);
</script>

<template>
  <section class="panel release" aria-label="Release download">
    <h3>Release download · F95 {{ thread }}</h3>
    <div v-if="!waiting" class="toolbar">
      <label>Expected version <input v-model.trim="version" placeholder="Unknown" maxlength="120" /></label>
      <button class="primary" :disabled="locked" @click="begin(true)">Open release page</button>
      <button :disabled="locked" @click="begin(false)">Record a download already in progress</button>
    </div>
    <template v-else>
      <p><strong>{{ waiting.work.title }}</strong> · {{ waiting.expected || "Version unknown" }}
        · Opened {{ new Date(waiting.opened).toLocaleString() }} · {{ waiting.state }}</p>
      <p v-if="waiting.work.sameTitle">Another thread uses this title. A matching thread inside the package is required.</p>
      <template v-if="['pending','attached'].includes(waiting.state)">
        <p>Pick the finished Ren’Py ZIP for this thread. Desktop keeps the original and checks its contents before extraction.</p>
        <div class="toolbar">
          <button :disabled="locked" @click="begin(true)">Open release page</button>
          <button :disabled="locked" @click="choose(false)">Choose ZIP</button>
          <button :disabled="locked" @click="choose(true)">List ZIPs in a folder</button>
        </div>
        <label v-if="candidates">Available ZIPs · {{ candidates.files.length }}{{ candidates.limited ? ' shown, folder limit reached' : '' }}
          <select v-model="chosen" @change="source = chosen">
            <option value="">Choose a file</option>
            <option v-for="file in candidates.files" :key="file.path" :value="file.path">{{ file.name }} · {{ bytes(file.bytes) }}</option>
          </select>
        </label>
        <label>Finished ZIP<input v-model.trim="source" placeholder="Paste its full local path" spellcheck="false" autocomplete="off" /></label>
        <label>Install in<select v-model="root">
          <option value="">Choose a storage folder</option>
          <option v-for="d in destinations" :key="d.path" :value="d.path">{{ displayPath(d.path) }}</option>
        </select></label>
        <small v-if="!destinations.length">Use Settings to add an available storage folder first.</small>
        <label v-if="copies.length">Which copy?<select v-model="target">
          <option value="">Choose a copy to replace or install separately</option>
          <option v-for="copy in copies" :key="copy.id" :value="copy.id">Update {{ copy.version || 'unknown version' }} · {{ displayPath(copy.path) }}</option>
          <option value="new">Install a separate copy</option>
        </select></label>
        <button :disabled="locked || !root || !source || !target" @click="attach">Attach ZIP</button>
      </template>
      <section v-if="attachment && (matchesPreview || waiting.state !== 'attached')" class="review">
        <strong>{{ attachment.title }} · {{ attachment.version }}</strong>
        <small>{{ attachment.developer || 'Developer unknown' }} · {{ attachment.bundledThread ? 'Exact thread declared in ZIP' : 'Matching package title' }}</small>
        <small>Launcher {{ attachment.launcher || 'unknown' }} · Save namespace {{ attachment.namespace || (attachment.namespaceKnown ? 'local game saves' : 'unknown') }}</small>
        <small>ZIP {{ bytes(attachment.sourceBytes) }} · Extraction {{ bytes(attachment.stagingBytes) }} · Available {{ bytes(attachment.availableBytes) }}</small>
        <small>SHA-256 {{ attachment.sha256 }}</small>
        <small v-if="attachment.update">Replacing {{ attachment.update.version || 'unknown version' }} · {{ displayPath(attachment.update.from) }}</small>
        <button v-if="waiting.state === 'attached'" :disabled="locked || !attachment.canStage" @click="stage">Extract for review</button>
        <small v-if="!attachment.canStage">Insufficient space. Select another destination.</small>
      </section>
      <div v-if="ready">
        <p>{{ ready.title }} · {{ ready.version }} · {{ displayPath(ready.to || ready.destination || '') }}</p>
        <p>{{ ready.coverage }}</p>
        <small v-for="path in ready.currentSaves" :key="'from-' + path">Current saves · {{ displayPath(path) }}</small>
        <small v-for="path in ready.proposedSaves || ready.saves" :key="'to-' + path">Proposed saves · {{ displayPath(path) }}</small>
        <small v-if="ready.expectedSave">Expected saves · {{ displayPath(ready.expectedSave) }}</small>
        <p v-if="attachment?.installation">Test a real save after activation. The previous version stays available through Manage installations → Review rollback.</p>
        <p v-else>Installation registers a local copy. Only a play session can establish that it starts and loads your saves.</p>
        <label class="confirm"><input v-model="accepted" type="checkbox" /> I verified this thread, game, version and save locations.</label>
        <button class="primary" :disabled="locked || !accepted || ready.canActivate === false" @click="install">
          {{ attachment?.installation ? "Back up known saves and activate" : "Install this release" }}
        </button>
      </div>
      <button v-if="waiting.state !== 'staging'" :disabled="locked" @click="cancel">Cancel download review</button>
    </template>
    <p v-if="issue" role="alert">{{ issue }}</p>
    <details v-if="past.length">
      <summary>Download history · {{ past.length }}</summary>
      <div v-for="record in past" :key="record.id" class="review">
        <strong>{{ record.work.title }} · {{ record.attachment?.detectedVersion || record.expected || 'Unknown version' }} · {{ record.state }}</strong>
        <small>{{ new Date(record.opened).toLocaleString() }}</small>
        <small v-if="record.attachment">SHA-256 {{ record.attachment.sha256 }}</small>
        <small v-if="record.attachment?.detectedLauncher">Launcher · {{ displayPath(record.attachment.detectedLauncher) }}</small>
        <small v-if="record.attachment?.detectedNamespace">Save namespace · {{ record.attachment.detectedNamespace }}</small>
        <small v-if="record.installation">Installation {{ record.installation }}</small>
      </div>
    </details>
  </section>
</template>

<style scoped>
.release { margin-top: 16px; overflow-wrap: anywhere; }
h3 { margin-top: 0; }
label:not(.confirm), .review { display: grid; gap: 5px; margin: 9px 0; }
label > :is(input,select) { min-width: 0; width: 100%; }
label.confirm input { width: auto; }
.review { background: var(--raised); border-radius: 6px; padding: 10px 12px; }
.review button { justify-self: start; }
small, .confirm { display: block; }
button { margin: 4px 5px 4px 0; }
</style>
