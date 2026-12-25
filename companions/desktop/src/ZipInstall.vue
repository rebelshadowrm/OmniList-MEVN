<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { open } from "@tauri-apps/plugin-dialog";
import { action, displayPath, lastPart, useLibrary, type Directory } from "./library";

type Plan = {
  source: string;
  root: string;
  sourceBytes: number;
  stagingBytes: number;
  availableBytes: number;
  canStage: boolean;
  reviewDigest: string;
};
type Pending = {
  operation: string;
  source: string;
  container: string;
  state: "staging" | "ready" | "failed";
};
type Review = {
  operation: string;
  title: string;
  version: string | null;
  launcher: string | null;
  destination: string;
  bytes: number;
  expectedSave: string | null;
  saves: string[];
  coverage: string;
  reviewDigest: string;
};
const props = defineProps<{ directories?: Directory[] }>();
const emit = defineEmits<{ select: [string, string] }>();
const db = useLibrary();
const destinations = computed(() => (props.directories || [])
  .filter(d => d.role !== "backup" && d.available && d.moveDestination));
const root = ref("");
const source = ref("");
const plan = ref<Plan>();
const pending = ref<Pending[]>([]);
const review = ref<Review>();
const approved = ref(false);
const error = ref("");
const formatBytes = (bytes: number) => bytes >= 1048576
  ? (bytes / 1048576).toLocaleString(undefined, { maximumFractionDigits: 2 }) + " MiB"
  : bytes.toLocaleString() + " bytes";
const panel = ref<HTMLDetailsElement>();

watch([root, source], () => { plan.value = undefined; });
watch(destinations, dirs => {
  if (!dirs.some(d => d.path === root.value)) root.value = "";
});

async function refresh() {
  try {
    pending.value = await action<Pending[]>("zip_installations");
    if (pending.value.length && panel.value) panel.value.open = true;
    error.value = "";
  } catch (e) {
    error.value = String(e);
  }
}
onMounted(refresh);

async function chooseZip() {
  const chosen = await open({ multiple: false, filters: [{ name: "Game ZIP", extensions: ["zip"] }] });
  if (typeof chosen === "string") source.value = chosen;
}
function preview() {
  db.run(async () => {
    plan.value = undefined;
    plan.value = await action<Plan>("preview_zip", { source: source.value, root: root.value });
    return "";
  });
}
function stage() {
  const p = plan.value;
  if (!p?.canStage) return;
  db.run(async () => {
    review.value = undefined;
    approved.value = false;
    plan.value = undefined;
    try {
      const staged = await action<{ operation: string }>("stage_zip", {
        source: p.source, root: p.root, expected: p.reviewDigest,
      });
      review.value = await action<Review>("review_zip", { operation: staged.operation });
      return "Review the extracted game before installing.";
    } finally {
      await refresh();
    }
  });
}
function inspect(operation: string) {
  db.run(async () => {
    approved.value = false;
    review.value = undefined;
    review.value = await action<Review>("review_zip", { operation });
    return "";
  });
}
function abandon(operation: string) {
  db.run(async () => {
    await action("abandon_zip", { operation });
    approved.value = false;
    review.value = undefined;
    await refresh();
    return "Review closed. The ZIP and any extracted files are retained.";
  });
}
function install() {
  const r = review.value;
  if (!r || !approved.value) return;
  db.run(async () => {
    approved.value = false;
    const accepted = await action<{ installation: string; media: string }>("install_zip", {
      operation: r.operation, review: r.reviewDigest, approved: true,
    });
    review.value = undefined;
    source.value = "";
    await refresh();
    await db.refresh();
    emit("select", accepted.media, accepted.installation);
    return "Installed locally. The original ZIP is unchanged.";
  });
}
</script>

<template>
  <details ref="panel" class="panel">
    <summary>Install a new game from a ZIP</summary>
    <p>
      Choose a trusted Ren’Py release. Extraction creates a separate copy for review.
      To update an existing game, open its installation and choose a replacement there.
    </p>
    <div class="line">
      <label>Downloaded ZIP
        <input v-model.trim="source" aria-label="Downloaded ZIP" autocomplete="off" spellcheck="false"
          placeholder="Paste the full file path" :disabled="db.busy" />
      </label>
      <button :disabled="db.busy" @click="chooseZip">Choose a ZIP</button>
    </div>
    <div class="line">
      <label>Install in
        <select v-model="root" aria-label="Install in" :disabled="db.busy">
          <option value="">Select a library directory</option>
          <option v-for="dir in destinations" :key="dir.path" :value="dir.path">
            {{ dir.name || lastPart(dir.path) }} · {{ displayPath(dir.path) }}
          </option>
        </select>
      </label>
      <button :disabled="!source || !root || db.busy" @click="preview">Preview ZIP</button>
    </div>
    <p v-if="!destinations.length">Register an available library directory first.</p>
    <div v-if="plan">
      <p>
        {{ formatBytes(plan.sourceBytes) }} download ·
        {{ formatBytes(plan.stagingBytes) }} extracted ·
        {{ formatBytes(plan.availableBytes) }} free
      </p>
      <p v-if="!plan.canStage" role="alert">Choose a directory with more space.</p>
      <button :disabled="db.busy || !plan.canStage" @click="stage">Extract for review</button>
    </div>
    <p v-if="error" role="alert">{{ error }}</p>
    <article v-for="item in pending" :key="item.operation" class="panel">
      <strong>{{ lastPart(item.source) }} · {{ item.state }}</strong>
      <p class="path">{{ displayPath(item.container) }}</p>
      <button v-if="item.state === 'ready'" :disabled="db.busy" @click="inspect(item.operation)">Review extracted files</button>
      <button :disabled="db.busy" @click="abandon(item.operation)">Close review and keep files</button>
      <div v-if="review?.operation === item.operation">
        <h3>{{ review.title }} · {{ review.version || "Unknown version" }}</h3>
        <p class="path">{{ displayPath(review.destination) }} · {{ formatBytes(review.bytes) }}</p>
        <p class="path">{{ review.launcher ? displayPath(review.launcher) : "Choose a launcher after installation" }}</p>
        <p>Save coverage · {{ review.coverage }}</p>
        <p v-for="save in review.saves" :key="save" class="path">{{ displayPath(save) }}</p>
        <p v-if="!review.saves.length">No existing save folders detected.</p>
        <p v-if="review.expectedSave" class="path">Expected save folder · {{ displayPath(review.expectedSave) }}</p>
        <p>The game stays local until you choose to link it. Installation will leave the original ZIP in place and the game closed.</p>
        <label><input v-model="approved" type="checkbox" :disabled="db.busy" /> I reviewed this game and its save locations.</label>
        <button :disabled="!approved || db.busy" @click="install">Install this copy</button>
      </div>
    </article>
  </details>
</template>
