<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { action, displayPath, lastPart, useLibrary, type Directory, type Entry, type Media } from "./library";

const props = defineProps<{ directories?: Directory[]; initial: Media[] }>();
const emit = defineEmits<{ review: [string, string] }>();
const db = useLibrary();
const source = ref("");
const destination = ref("");
const query = ref("");
const page = ref(1);
const selected = ref<string[]>([]);
const pageSize = 25;
const selectionLimit = 100;
const shortcutSpansFolders = computed(() => {
  const active = new Set(props.initial.map((game) => game.active));
  return new Set(db.entries.filter((entry) => active.has(entry.id) && entry.available).map((entry) => entry.root)).size > 1;
});
const sourceDir = computed(() => props.directories?.find((d) => d.path === source.value));
const destinations = computed(() => (props.directories || [])
  .filter((d) => d.moveDestination && d.path !== source.value));
const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const installed = computed(() => sourceDir.value?.available
  ? db.entries.filter((e) => e.root === source.value && e.available && !e.embeddedIn)
    .sort((a, b) => byName.compare(a.title, b.title) || byName.compare(a.path, b.path))
  : []);
const pending = (entry: Entry) => entry.operations.some((o) => o.status === "staging" || o.status === "ready");
const filtered = computed(() => {
  const search = query.value.trim().toLocaleLowerCase();
  return installed.value.filter((entry) => [entry.title, entry.detectedTitle, entry.version, lastPart(entry.path)]
    .some((field) => field?.toLocaleLowerCase().includes(search)));
});
const pages = computed(() => Math.max(1, Math.ceil(filtered.value.length / pageSize)));
const visible = computed(() => filtered.value.slice((page.value - 1) * pageSize, page.value * pageSize));
const selectablePage = computed(() => visible.value.filter((entry) => !pending(entry) && !selected.value.includes(entry.id)));

type PreviewRow = { installation: string; title?: string; version?: string | null; path?: string; bytes?: number; error?: string };
type Preview = { digest: string; rows: PreviewRow[]; required: number; free: number | null; fits: boolean | null; volume: string };
const preview = ref<Preview>();
const previewTitle = ref<HTMLElement>();
const valid = computed(() => preview.value?.rows.filter((r) => !r.error).length || 0);

function describe(dir: Directory) {
  return dir.name || lastPart(displayPath(dir.path)) || displayPath(dir.path);
}
function bytes(value: number | null | undefined) {
  if (value == null) return "Unknown";
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GiB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${value} B`;
}
function changeSource(path: string) {
  if (source.value === path) return;
  source.value = path;
  query.value = "";
  page.value = 1;
  selected.value = [];
  destination.value = "";
  preview.value = undefined;
}
watch(() => props.directories, (dirs) => {
  if (dirs?.some((d) => d.path === source.value)) return;
  const ids = new Set(props.initial.map((entry) => entry.active));
  const seeds = db.entries.filter((entry) => ids.has(entry.id) && entry.available && !entry.embeddedIn && !pending(entry));
  const first = dirs?.find((dir) => dir.available && seeds.some((entry) => entry.root === dir.path))
    || dirs?.find((dir) => dir.available) || dirs?.[0];
  changeSource(first?.path || "");
  selected.value = seeds.filter((entry) => entry.root === first?.path).map((entry) => entry.id).slice(0, selectionLimit);
}, { immediate: true });
watch(destinations, (choices) => {
  if (!choices.some((dir) => dir.path === destination.value)) destination.value = "";
});
watch(query, () => (page.value = 1));
watch(pages, (total) => (page.value = Math.min(page.value, total)));
watch(() => selected.value.map((id) => {
  const entry = installed.value.find((e) => e.id === id && !pending(e));
  return entry ? [id, entry.path, entry.version, entry.title] : [id];
}), (current, previous) => {
  const eligible = current.filter((row) => row.length > 1).map(([id]) => id);
  if (eligible.length !== selected.value.length) {
    selected.value = selected.value.filter((id) => eligible.includes(id));
  }
  if (JSON.stringify(current) !== JSON.stringify(previous)) preview.value = undefined;
});
watch(destination, () => (preview.value = undefined));

function selectPage() {
  selected.value = [...selected.value, ...selectablePage.value.map((entry) => entry.id)].slice(0, selectionLimit);
}
function move(stage: boolean) {
  const reviewed = preview.value;
  if (!selected.value.length || !destination.value || (stage && (!reviewed || !valid.value || reviewed.fits === false))) return;
  const generation = db.accountGeneration;
  const fields = { source: source.value, destination: destination.value, installations: [...selected.value] };
  db.run(async () => {
    preview.value = undefined;
    if (!stage) {
      const result = await action<Preview>("storage_move", fields);
      if (generation === db.accountGeneration) {
        preview.value = result;
        await nextTick();
        previewTitle.value?.focus();
      }
      return "";
    }
    const result = await action<{ staged: number; results: { installation: string; error?: string }[] }>(
      "storage_move", { ...fields, digest: reviewed!.digest },
    );
    if (generation !== db.accountGeneration) return "";
    const failures = result.results.filter((row) => row.error)
      .map((row) => `${reviewed?.rows.find((entry) => entry.installation === row.installation)?.title || "Installation"}: ${row.error}`);
    return [`${result.staged} copies staged. Open Installations to review and activate each copy.`, ...failures].join("\n");
  });
}
</script>

<template>
  <section class="panel folder-storage" aria-labelledby="folder-storage-title">
    <h2 id="folder-storage-title">Move installations</h2>
    <p v-if="!directories">Loading registered folders…</p>
    <p v-else-if="!directories.length">Add a game folder in Settings to manage its installations here.</p>
    <template v-else>
      <p v-if="shortcutSpansFolders">The Library selection spans multiple folders. Review each source folder separately.</p>
      <label class="folder-field">Source folder
        <select :value="source" :disabled="db.busy" @change="changeSource(($event.target as HTMLSelectElement).value)">
          <option v-for="dir in directories" :key="dir.path" :value="dir.path">
            {{ describe(dir) }}{{ dir.available ? "" : " (unavailable)" }}
          </option>
        </select>
      </label>
      <template v-if="sourceDir">
        <p class="path">{{ displayPath(sourceDir.path) }}</p>
        <p v-if="!sourceDir.available">Source folder unavailable. Reconnect the volume or check access.</p>
        <p v-else>
          {{ installed.length }} available installations in this folder
          · {{ sourceDir.freeOnVolume == null ? "Free space unknown" : `${bytes(sourceDir.freeOnVolume)} free` }}
          on volume {{ displayPath(sourceDir.volume || "") || "for this folder" }}
        </p>
      </template>
      <template v-if="installed.length">
        <fieldset :disabled="db.busy">
          <legend class="folder-legend">Select installation copies</legend>
          <div class="toolbar">
            <input v-model="query" type="search" aria-label="Search installations" placeholder="Search installations" />
            <button :disabled="!selectablePage.length || selected.length === selectionLimit" @click="selectPage">Select page</button>
            <button :disabled="!selected.length" @click="selected = []">Clear selection</button>
          </div>
          <p class="folder-count" aria-live="polite">{{ filtered.length }} matching · {{ selected.length }} selected (up to {{ selectionLimit }})</p>
          <div class="toolbar folder-destination">
            <label class="folder-field">Destination directory
              <select v-model="destination" aria-label="Destination directory" :disabled="!destinations.length">
                <option value="">Choose a destination</option>
                <option v-for="dir in destinations" :key="dir.path" :value="dir.path">
                  {{ describe(dir) }} · {{ displayPath(dir.path) }}
                </option>
              </select>
            </label>
            <button :disabled="!selected.length || !destination" @click="move(false)">Preview moves</button>
          </div>
          <p v-if="!destinations.length">Register another available game folder in Settings to choose a destination.</p>
          <p v-if="!filtered.length">No installations match this search.</p>
          <ul v-else class="folder-installations">
            <li v-for="entry in visible" :key="entry.id" class="folder-installation">
              <label>
                <input type="checkbox" v-model="selected" :value="entry.id"
                  :aria-label="`Select ${entry.title}, ${entry.version || 'unknown version'}, ${lastPart(entry.path)}`"
                  :disabled="pending(entry) || (selected.length === selectionLimit && !selected.includes(entry.id))" />
                <span><strong>{{ entry.title }}</strong>
                  <small class="path" :title="displayPath(entry.path)">{{ displayPath(entry.path) }}</small>
                </span>
              </label>
              <span>{{ entry.version || "Unknown version" }}</span>
              <button v-if="pending(entry)" @click="emit('review', entry.media, entry.id)">Review staged copy</button>
            </li>
          </ul>
          <div v-if="pages > 1" class="toolbar" aria-label="Installation pages">
            <button :disabled="page === 1" @click="page--">Previous page</button>
            <span aria-live="polite">Page {{ page }} of {{ pages }}</span>
            <button :disabled="page === pages" @click="page++">Next page</button>
          </div>
        </fieldset>
        <div v-if="preview" class="folder-preview" aria-label="Move preview">
          <h3 ref="previewTitle" tabindex="-1">Move preview</h3>
          <p class="path">Destination: {{ displayPath(destination) }}</p>
          <p>{{ valid }} of {{ preview.rows.length }} can be staged · {{ bytes(preview.required) }} estimated copy size.
            {{ preview.free == null ? "Free space unknown" : `${bytes(preview.free)} free` }} on volume {{ displayPath(preview.volume) }}.
          </p>
          <p v-if="preview.fits === false" role="alert">Insufficient free space on the destination volume.</p>
          <ul class="folder-installations">
            <li v-for="row in preview.rows" :key="row.installation">
              <strong>{{ row.title || db.entries.find((e) => e.id === row.installation)?.title || "Installation" }}</strong>
              <small class="path">{{ row.error || `${row.version || "Unknown version"} · ${displayPath(row.path || "")} · ${bytes(row.bytes)}` }}</small>
            </li>
          </ul>
          <p>Staging creates a verified copy. Open Installations to review activation. The original stays in place for rollback.</p>
          <button :disabled="db.busy || !valid || preview.fits === false" @click="move(true)">Stage valid moves</button>
        </div>
      </template>
      <p v-else-if="sourceDir?.available">No available installations in this registered folder.</p>
    </template>
  </section>
</template>

<style scoped>
.folder-storage, .folder-preview, .folder-field, .folder-installations, .folder-installation label > span {
  min-width: 0;
}
.folder-storage .path { overflow-wrap: anywhere; }
.folder-field { display: grid; gap: .25rem; max-width: 34rem; }
.folder-field select { width: 100%; min-width: 0; }
fieldset { min-width: 0; border: 0; margin: 0; padding: 0; }
.folder-legend { font-weight: 600; margin-bottom: .4rem; padding: 0; }
.folder-count { margin: .5rem 0; }
.folder-installations { list-style: none; padding: 0; margin: .25rem 0 .75rem; }
.folder-installations li { padding: .45rem 0; border-bottom: 1px solid var(--line); }
.folder-installation { display: flex; align-items: center; justify-content: space-between; gap: .75rem; flex-wrap: wrap; }
.folder-installation label { display: flex; align-items: center; gap: .5rem; min-width: 0; flex: 1 1 15rem; overflow-wrap: anywhere; }
.folder-installation small, .folder-preview small { display: block; }
.folder-destination { margin-top: .75rem; align-items: end; }
.folder-destination .folder-field { flex: 1 1 15rem; }
.folder-preview { margin-top: 1rem; }
</style>
