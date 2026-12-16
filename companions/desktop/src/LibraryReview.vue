<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { open } from "@tauri-apps/plugin-dialog";
import { action, lastPart, useLibrary } from "./library";

const emit = defineEmits<{ select: [string]; inbox: [] }>();
const props = defineProps<{ active: boolean }>();
const db = useLibrary();
const labels = {
  new_to_library: "New to library",
  already_tracked_or_played: "Already tracked / played",
  known_installed: "Known installed",
  possible_update: "Possible update",
  stale_or_same_version: "Stale / same version",
  ambiguous: "Ambiguous",
};
type Category = keyof typeof labels;
type Row = {
  title: string;
  source: string;
  class: Category;
  reason: string;
  media: string | null;
  inAccount: boolean;
  copies: number;
  installed: boolean;
  observedVersion: string | null;
  unknownInstalledVersion: boolean;
  locallyReportedVersion: string | null;
  playedVersion: string | null;
  cachedRelease: string | null;
  playEvidence: "recorded" | "likely_played" | "not_confirmed";
  saveEvidence: "save_files" | "location_only" | "none_recorded";
  folderLabel: string | null;
  folderTitleDiffers: boolean;
  engine: string | null;
  folderEngine: string | null;
  ratingSeed: number | null;
  existingRating: number | null;
  note: string | null;
};
type Preview = {
  rows: Row[];
  counts: Record<Category, number>;
  accountSnapshotComplete: boolean;
  accountEntries: number;
  representedInstallations: number;
  physicalInstallations: number;
  localgenRows: number;
  browserRows: number;
};

const localgen = defineModel<string | null>("localgen", { required: true });
const seeds = ref(false);
const preview = ref<Preview>();
const category = ref<Category | "all">("all");
const term = ref("");
const onlyUnknown = ref(false);
const page = ref(0);
const noteRow = ref<Row>();
const note = ref("");
const size = 50;
const filtered = computed(() => (preview.value?.rows || []).filter((row) =>
  (category.value === "all" || row.class === category.value) &&
  (!onlyUnknown.value || row.unknownInstalledVersion) &&
  row.title.toLowerCase().includes(term.value.trim().toLowerCase()),
));
const visible = computed(() => filtered.value.slice(page.value * size, (page.value + 1) * size));
watch([category, term, onlyUnknown], () => (page.value = 0));
watch(() => db.accountGeneration, () => {
  preview.value = undefined;
  noteRow.value = undefined;
  if (!db.busy) inspect();
});

async function read(resetPage = true) {
  const account = db.accountGeneration;
  const result = await action<Preview>("library_review", {
    localgen: localgen.value,
    grade_seeds: seeds.value,
  });
  if (account !== db.accountGeneration) return;
  preview.value = result;
  page.value = resetPage ? 0 : Math.min(page.value, Math.max(0, Math.ceil(filtered.value.length / size) - 1));
}
watch(() => props.active, (active) => {
  if (active) void read(false).catch((error) => { db.message = String(error); });
});
function inspect() {
  db.run(async () => {
    await read();
    return "";
  });
}
function choose() {
  db.run(async () => {
    const path = await open({ filters: [{ name: "LocalGen export", extensions: ["json"] }] });
    if (!path) return "";
    localgen.value = path;
    await read();
    return "";
  });
}
function fetchAccount() {
  db.run(async () => {
    await action("refresh_review_account");
    await read();
    return "Account evidence refreshed.";
  });
}
function edit(row: Row) {
  noteRow.value = row;
  note.value = row.note ?? "";
}
function saveNote() {
  const media = noteRow.value?.media;
  if (!media) return;
  db.run(async () => {
    await action("review_note", { media, note: note.value });
    noteRow.value = undefined;
    await read();
    return "Local progress note saved.";
  });
}
onMounted(inspect);
</script>

<template>
  <section class="panel">
    <h2>Library review</h2>
    <p>OmniList tracking is the account library. Desktop adds evidence from installs, saves, LocalGen and the Browser inbox.</p>
    <div class="toolbar">
      <button :disabled="db.busy || !db.account" @click="fetchAccount">Refresh account evidence</button>
      <button :disabled="db.busy" @click="choose">Choose LocalGen export</button>
      <button :disabled="db.busy" @click="emit('inbox')">Open Browser inbox</button>
      <small v-if="localgen">{{ lastPart(localgen) }}</small>
      <label><input v-model="seeds" type="checkbox" :disabled="db.busy" @change="inspect" /> Preview grade seeds</label>
    </div>
    <p v-if="preview && !preview.accountSnapshotComplete" role="status">
      Account evidence is incomplete. Refresh after signing in to identify items new to the account.
    </p>
    <template v-if="preview">
      <p>
        {{ preview.rows.length }} review rows · {{ preview.representedInstallations }} of
        {{ preview.physicalInstallations }} installations · {{ preview.accountEntries }} account records ·
        {{ preview.localgenRows }} LocalGen rows · {{ preview.browserRows }} inbox IDs
      </p>
      <div class="toolbar">
        <label>Classification
          <select v-model="category">
            <option value="all">All classifications</option>
            <option v-for="(name, key) in labels" :key="key" :value="key">
              {{ name }} ({{ preview.counts[key] }})
            </option>
          </select>
        </label>
        <input v-model="term" type="search" aria-label="Search review titles" placeholder="Search titles" />
        <label><input v-model="onlyUnknown" type="checkbox" /> Unknown installed version</label>
      </div>
      <p v-if="seeds">Grade suggestions use S 9, A 8, B 7, C 6 and D 5. Ratings are unchanged.</p>
      <div v-if="noteRow" class="record">
        <label>Local progress note for {{ noteRow.title }}
          <textarea v-model="note" maxlength="2000" rows="2"></textarea>
        </label>
        <button :disabled="db.busy" @click="saveNote">Save progress note</button>
        <button @click="noteRow = undefined">Cancel</button>
      </div>
      <p v-if="!visible.length">No review rows match these filters.</p>
      <div v-else class="dense-scroll audit-scroll">
        <table class="dense-table">
          <thead>
            <tr><th>Game</th><th>Classification</th><th>Versions</th><th>Play and save evidence</th><th>Folder evidence</th><th>Personal rating</th><th>Review</th></tr>
          </thead>
          <tbody>
            <tr v-for="(row, i) in visible" :key="i">
              <td>{{ row.title }}<small>{{ row.source }}{{ row.inAccount ? " · In account" : "" }}</small></td>
              <td>{{ labels[row.class] }}<small>{{ row.reason }}</small></td>
              <td>
                <span v-if="row.installed">{{ row.observedVersion || "Unknown installed version" }}</span>
                <span v-else>No available installation</span>
                <small v-if="row.locallyReportedVersion">LocalGen hint {{ row.locallyReportedVersion }}</small>
                <small v-if="row.playedVersion">Played {{ row.playedVersion }}</small>
                <small v-if="row.cachedRelease">Cached release {{ row.cachedRelease }}</small>
              </td>
              <td>
                {{ row.playEvidence === "recorded" ? "Play recorded" : row.playEvidence === "likely_played" ? "Likely played" : "Play not confirmed" }}
                <small>{{ row.saveEvidence === "save_files" ? "Save files recorded" : row.saveEvidence === "location_only" ? "Save location recorded" : "No save evidence recorded" }}</small>
                <small v-if="row.engine">{{ row.engine }} detected</small>
              </td>
              <td>
                {{ row.folderLabel || "—" }}
                <small v-if="row.folderEngine">LocalGen engine {{ row.folderEngine }}</small>
                <small v-if="row.folderTitleDiffers">LocalGen title differs from detected title</small>
              </td>
              <td>
                <span v-if="row.existingRating !== null">{{ row.existingRating }}/10</span>
                <span v-else-if="row.ratingSeed !== null">Suggested {{ row.ratingSeed }}/10</span>
                <span v-else>—</span>
              </td>
              <td>
                <button v-if="row.media" @click="emit('select', row.media)">Open game</button>
                <button v-if="row.media && row.class !== 'ambiguous'" @click="edit(row)">{{ row.note ? "Edit note" : "Add note" }}</button>
                <button v-if="row.source === 'Browser inbox'" @click="emit('inbox')">Review in inbox</button>
                <small v-if="row.note">{{ row.note }}</small>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="filtered.length > size" class="toolbar">
        <button :disabled="page === 0" @click="page--">Previous page</button>
        <span>{{ page * size + 1 }}–{{ Math.min((page + 1) * size, filtered.length) }} of {{ filtered.length }}</span>
        <button :disabled="(page + 1) * size >= filtered.length" @click="page++">Next page</button>
      </div>
    </template>
  </section>
</template>
