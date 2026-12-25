<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { open } from "@tauri-apps/plugin-dialog";
import { action, lastPart, useLibrary } from "./library";

import HistoryReview from "./HistoryReview.vue";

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
  accountBound: boolean;
  provider: string | null;
  externalId: string | null;
  accountTitle: string | null;
  accountId: string | null;
  installation: string | null;
  f95Thread: string | null;
  hasProvider: boolean;
  claims: { provider: string; externalId: string; verification: string }[] | null;
  unresolvedReason: string | null;
  nextAction: string | null;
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
  works: number;
  unlinkedF95: number;
  accountWorks: number;
  unboundWorks: number;
  inboxTotal: number;
  dismissed: number;
  unresolved: { reason: string; action: string; rows: number }[];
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
const issue = ref("");
const selected = ref<Row>();
const proposal = ref<{ approval: string; title: string; entity: string; references: { provider: string; externalId: string }[] }>();
const copies = computed(() => new Map(db.entries.map(copy => [copy.id, copy])));
function clearSelection() {
  selected.value = undefined;
  proposal.value = undefined;
}
function accountLink(row: Row, approval?: string) {
  const generation = db.accountGeneration;
  clearSelection();
  db.run(async () => {
    try {
      const result = await action<NonNullable<typeof proposal.value> & { verifiedRevision?: number }>(
        "desktop_review_enrollment", { media: row.media, approval: approval ?? null });
      if (generation !== db.accountGeneration) return "";
      if (result.verifiedRevision != null) return "Account link verified at revision " + result.verifiedRevision;
      selected.value = row;
      proposal.value = result;
      return "";
    } finally {
      await read(false);
    }
  });
}
type Resolution = { state: "exact" | "candidates" | "unmatched"; omniListId?: string };
const resolution = ref<Record<string, Resolution>>({});
const batchStatus = ref("");
const checking = ref(false);
const resolutionFilter = ref("");
const threadIds = computed(() => [...new Set((preview.value?.rows ?? [])
  .flatMap(row => row.installed && row.f95Thread ? [row.f95Thread] : []))]);
const checked = computed(() => threadIds.value.filter(id => resolution.value[id]));
const exact = computed(() => checked.value.filter(id => resolution.value[id].state === "exact"));
const resolutionLabels = {
  exact: "Exact OmniList catalog match", candidates: "Multiple or uncertain catalog matches",
  unmatched: "F95 thread missing from the OmniList catalog", pending: "Catalog check pending",
};
let epoch = 0;
onUnmounted(() => { epoch++; });
watch(() => db.accountGeneration, () => {
  epoch++;
  resolution.value = {};
  batchStatus.value = "";
  resolutionFilter.value = "";
});
function checkThreads() {
  if (checked.value.length === threadIds.value.length) resolution.value = {};
  const current = ++epoch;
  const generation = db.accountGeneration;
  clearSelection();
  db.run(async () => {
    checking.value = true;
    const ids = threadIds.value.filter(id => !resolution.value[id]);
    try {
      for (let i = 0; i < ids.length; i += 25) {
        if (epoch !== current || generation !== db.accountGeneration || !props.active) break;
        const batch = ids.slice(i, i + 25);
        batchStatus.value = "Checking F95 references in the OmniList catalog";
        const { items } = await action<{ items: (Resolution & { reference: { externalId: string } })[] }>(
          "catalog_resolve", { origin: db.accountOrigin,
            items: batch.map((providerId, j) => ({ key: "game-" + j, provider: "F95", providerId })) });
        if (epoch !== current || generation !== db.accountGeneration) return "";
        for (const item of items) resolution.value[item.reference.externalId] = item;
        if (i + 25 < ids.length) await new Promise(resolve => setTimeout(resolve, 400));
      }
      return "";
    } finally {
      checking.value = false;
      if (generation === db.accountGeneration) batchStatus.value =
        checked.value.length < threadIds.value.length ? "Check paused. Resume to check remaining IDs." : "Catalog check complete.";
    }
  });
}
const size = 50;

const filtered = computed(() => (preview.value?.rows || []).filter((row) =>
  (!resolutionFilter.value || row.installed && row.f95Thread &&
    (resolution.value[row.f95Thread]?.state ?? "pending") === resolutionFilter.value) &&
  (!issue.value || row.unresolvedReason + "|" + row.nextAction === issue.value) &&
  (category.value === "all" || row.class === category.value) &&
  (!onlyUnknown.value || row.unknownInstalledVersion) &&
  row.title.toLowerCase().includes(term.value.trim().toLowerCase()),
));
const visible = computed(() => filtered.value.slice(page.value * size, (page.value + 1) * size));
watch([category, term, onlyUnknown, issue, resolutionFilter], () => (page.value = 0));
watch([category, term, onlyUnknown, issue, resolutionFilter, page, localgen, seeds, () => props.active, () => db.accountGeneration], clearSelection);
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
  if (!result.unresolved.some(item => item.reason + "|" + item.action === issue.value)) issue.value = "";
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
    clearSelection();
    try {
      await action("refresh_review_account");
    } finally {
      await read();
    }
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
      <section v-if="threadIds.length" aria-label="F95 catalog coverage">
        <div class="toolbar">
          <button v-if="checking" @click="epoch++">Pause catalog check</button>
          <button v-else :disabled="db.busy || !db.account || db.syncing" @click="checkThreads">
            {{ checked.length && checked.length < threadIds.length ? "Resume catalog check" : "Check F95 IDs in OmniList" }}
          </button>
          <label>F95 catalog status
            <select v-model="resolutionFilter">
              <option value="">All review rows</option>
              <option v-for="(name, key) in resolutionLabels" :key="key" :value="key">{{ name }}</option>
            </select>
          </label>
        </div>
        <small>Checks send only F95 thread IDs to OmniList. Each account addition still needs review.</small>
        <p role="status">{{ batchStatus }} {{ checked.length }} of {{ threadIds.length }} distinct installed threads checked.
          {{ exact.length }} exact matches. {{ checked.length - exact.length }} need review.</p>
      </section>
      <p>{{ preview.works }} library games · {{ preview.unlinkedF95 }} without F95 · {{ preview.accountWorks }} bound to an account entry · {{ preview.unboundWorks }} without an account binding</p>
      <p>
        {{ preview.rows.length }} review rows · {{ preview.representedInstallations }} of
        {{ preview.physicalInstallations }} installations · {{ preview.accountEntries }} account records ·
        {{ preview.localgenRows }} LocalGen rows · {{ preview.browserRows }} of {{ preview.inboxTotal }} inbox IDs ({{ preview.dismissed }} dismissed)
      </p>
      <div class="toolbar">
        <label>Unresolved evidence
          <select v-model="issue">
            <option value="">All rows</option>
            <option v-for="item in preview.unresolved" :key="item.reason + item.action" :value="item.reason + '|' + item.action">{{ item.reason }} · {{ item.action }} ({{ item.rows }})</option>
          </select>
        </label>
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
      <section v-if="selected?.media" class="panel">
        <h3>{{ selected.title }} · {{ selected.source }}</h3>
        <p>{{ selected.reason }} · {{ selected.copies }} local copies</p>
        <template v-if="proposal">
          <p>No account binding. Add {{ proposal.title }} ({{ proposal.entity }}) to your account.</p>
          <small v-for="ref in proposal.references" :key="ref.provider + ref.externalId">{{ ref.provider }} {{ ref.externalId }}</small>
          <p>Only this game will be added. Existing ratings, notes, status and progress are preserved. Saves, folder grades and play suggestions stay local.</p>
          <button :disabled="db.busy || db.syncing" @click="accountLink(selected, proposal.approval)">Add selected game</button>
        </template>
        <HistoryReview v-else-if="selected.accountBound" :key="selected.media" :media="selected.media" @changed="read(false)" />
        <button :disabled="db.busy" @click="clearSelection">Close preview</button>
      </section>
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
              <td>{{ row.title }}<small>{{ row.source }} · {{ row.accountBound ? "Account bound" : "No account binding" }}</small>
                <small v-if="row.accountId">{{ row.accountTitle }} · {{ row.accountId }}</small>
                <small v-if="row.provider">{{ row.provider }} {{ row.externalId }}</small>
                <small v-if="row.f95Thread && row.provider !== 'F95'">F95 {{ row.f95Thread }}</small>
                <small v-if="row.installed && row.f95Thread && resolution[row.f95Thread]">
                  {{ resolutionLabels[resolution[row.f95Thread].state] }} {{ resolution[row.f95Thread].omniListId }}
                </small>
                <small v-for="claim in row.claims" :key="claim.provider + claim.externalId">{{ claim.provider }} {{ claim.externalId }} · {{ claim.verification }} claim</small>
              </td>
              <td>{{ labels[row.class] }}<small>{{ row.reason }}</small><small v-if="row.nextAction">{{ row.unresolvedReason }} · {{ row.nextAction }}</small></td>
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
                <template v-if="row.installation && copies.has(row.installation)">
                  <small :title="copies.get(row.installation)!.path">{{ lastPart(copies.get(row.installation)!.path) }} · {{ copies.get(row.installation)!.details.versionConfidence || "unknown confidence" }}</small>
                  <small>{{ copies.get(row.installation)!.saves.length }} save locations for this copy</small>
                </template>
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
                <button v-if="row.media && row.accountBound" :disabled="db.busy" @click="clearSelection(); selected = row">Preview history</button>
                <button v-else-if="row.media && (row.hasProvider || row.f95Thread) && !row.inAccount && row.class !== 'ambiguous' && preview.accountSnapshotComplete" :disabled="db.busy || db.syncing" @click="accountLink(row)">Preview account link</button>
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
