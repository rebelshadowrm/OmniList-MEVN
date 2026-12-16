<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { open } from "@tauri-apps/plugin-dialog";
import BrowserInbox from "./BrowserInbox.vue";
import LibraryReview from "./LibraryReview.vue";
import LocalGen from "./LocalGen.vue";
import PlayEvidence from "./PlayEvidence.vue";
import { action, displayPath, lastPart, useLibrary } from "./library";
const db = useLibrary();
const emit = defineEmits<{ select: [string] }>();
interface Rule {
  folder: string;
  rating: number | null;
  category: string | null;
  collection: string | null;
}
interface Match {
  reason: string;
  evidence: string;
  copies: {
    installation: string;
    media: string;
    title: string;
    path: string;
    version: string | null;
  }[];
}
interface Candidate {
  title: string;
  folder: string;
  grade: string;
  newRating: number | null;
  existingRating: number | null;
  category: string | null;
  collection: string | null;
}
interface Import {
  matched: number;
  unmatched: number;
  folders: Record<string, number>;
  rows: Candidate[];
  digest: string;
}
interface Inventory {
  bytes: number;
  matched: number;
  unmatched: number;
  unresolved: number;
  locations: {
    path: string;
    bytes: number;
    slots: number;
    persistent: number;
    partial: boolean;
    snapshotRecorded: boolean;
    owners: string[];
    sources: string[];
    versions: { version: string }[];
  }[];
}
type SaveLocation = Inventory["locations"][number];
const path = ref(""),
  importPlan = ref<Import>(),
  rules = ref<Rule[]>([]),
  approved = ref(false);
const inventory = ref<Inventory>(),
  store = ref<{ path: string | null; available: boolean }>(),
  matches = ref<Match[]>([]),
  scanned = ref(false);
const queue = ref<{ provider: string; externalId: string; title: string }[]>(
  [],
);
const section = ref("Library review"),
  term = ref("");
const reviewExport = ref<string | null>(null);
const ratingPreviewFilter = ref("all");
const saveFilter = ref("all");
const selectedSave = ref<SaveLocation>();
const saveTitle = ref("");
const saveQuery = ref("");
const saveMatches = computed(() => {
  const query = saveQuery.value.trim().toLocaleLowerCase();
  if (!query) return [];
  return db.media
    .filter((m) =>
      [m.title, ...m.aliases, ...(m.details?.aliases || [])].some((alias) =>
        alias.toLocaleLowerCase().includes(query),
      ),
    )
    .slice(0, 12);
});
const displayInventory = computed(
  () =>
    inventory.value?.locations
      .filter(
        (r) =>
          (saveFilter.value !== "unmatched" || !r.owners.length) &&
          (!term.value ||
            r.path
              .toLocaleLowerCase()
              .includes(term.value.toLocaleLowerCase())),
      )
      .slice(0, 150) || [],
);
const sizing = (n: number) =>
  n >= 1024 ** 3
    ? (n / 1024 ** 3).toFixed(2) + " GiB"
    : (n / 1024 ** 2).toFixed(2) + " MiB";
onMounted(async () => {
  try {
    await readStore();
    queue.value = await action("import_queue");
  } catch (e) {
    db.message = String(e);
  }
});
async function readStore() {
  store.value = await action("save_backup_root");
}
function pick() {
  db.run(async () => {
    const selected = await open({
      filters: [{ name: "OmniList export", extensions: ["json"] }],
    });
    if (!selected) return "";
    path.value = selected;
    importPlan.value = await action("inspect_import", {
      path: path.value,
      rules: rules.value,
    });
    approved.value = false;
    return "";
  });
}
function inspect() {
  db.run(async () => {
    importPlan.value = await action("inspect_import", {
      path: path.value,
      rules: rules.value,
    });
    approved.value = false;
    return "";
  });
}
function importFile() {
  db.run(async () => {
    if (!importPlan.value) return "";
    await action("apply_import", {
      path: path.value,
      rules: rules.value,
      digest: importPlan.value.digest,
      approved: approved.value,
    });
    matches.value = await action("match_groups");
    queue.value = await action("import_queue");
    scanned.value = true;
    approved.value = false;
    section.value = "Matches";
    return "Import evidence saved. Identity matches are ready for review.";
  });
}
function compare() {
  db.run(async () => {
    matches.value = await action("match_groups");
    scanned.value = true;
    return "";
  });
}
function group(row: Match, media: string) {
  db.run(async () => {
    const picked = row.copies
      .filter((i) => i.media !== media)
      .map((i) => i.installation);
    if (!picked.length) return "";
    const result = await action<{ rows: { error: string | null }[] }>(
      "group_batch",
      { media, installations: picked, approved: true },
    );
    const errors = result.rows.map((r) => r.error).filter(Boolean);
    matches.value = await action("match_groups");
    return [
      picked.length - errors.length + " installation(s) grouped.",
      ...errors,
    ].join("\n");
  });
}

function audit() {
  db.run(async () => {
    selectedSave.value = undefined;
    inventory.value = await action("save_inventory");
    return "";
  });
}
function reviewSave(row: SaveLocation) {
  selectedSave.value = row;
  saveTitle.value = lastPart(row.path);
  saveQuery.value = "";
}
function assignSave(media?: string) {
  db.run(async () => {
    const row = selectedSave.value;
    if (!row || !inventory.value) return "";
    if (media) {
      await action("attach_history", { path: row.path, media });
    } else {
      const result = await action<{ media: string }>("keep_history", {
        path: row.path,
        title: saveTitle.value.trim(),
      });
      media = result.media;
    }
    row.owners = [media];
    inventory.value.matched++;
    inventory.value.unmatched--;
    selectedSave.value = undefined;
    return "Save history linked. Open the game’s Saves page to back it up.";
  });
}
function chooseStore() {
  db.run(async () => {
    const path = await open({ directory: true });
    if (!path) return "";
    store.value = await action("save_backup_root", { path });
    return "Save backup destination selected.";
  });
}
</script>
<template>
  <section class="page workspace">
    <div class="page-heading">
      <div>
        <h1>Reconciliation</h1>
        <p>Organize existing copies and save history.</p>
      </div>
    </div>
    <nav class="tabs" aria-label="Reconciliation sections">
      <button
        v-for="s in ['Library review', 'LocalGen export', 'Import', 'Browser inbox', 'Matches', 'Save inventory', 'Play evidence']"
        :key="s"
        @click="section = s"
        :aria-current="section === s ? 'page' : undefined"
      >
        {{ s }}
      </button>
    </nav>
    <LibraryReview v-if="section === 'Library review'" v-model:localgen="reviewExport"
      @select="emit('select', $event)" @inbox="section = 'Browser inbox'" />
    <LocalGen v-else-if="section === 'LocalGen export'" :key="db.accountGeneration" />
    <PlayEvidence v-else-if="section === 'Play evidence'" :key="db.accountGeneration" @select="emit('select', $event)" />
    <template v-else-if="section === 'Import'">
      <section class="panel">
        <h2>Import existing classifications</h2>
        <p>
          Choose an AVN local import export. Exact paths preserve the original
          category and grade. Optional rules apply only to empty local fields.
        </p>
        <button @click="pick" :disabled="db.busy">Choose JSON export</button
        ><small v-if="path"> {{ lastPart(path) }}</small>
        <div v-if="importPlan">
          <p>
            {{ importPlan.matched }} exact installations ·
            {{ importPlan.unmatched }} unmatched rows
          </p>
          <details>
            <summary>
              {{ Object.keys(importPlan.folders).length }} original folder
              classifications
            </summary>
            <p v-for="(n, name) in importPlan.folders" :key="name">
              {{ name || "Unclassified" }} · {{ n }}
            </p>
          </details>
          <h3>Optional mappings</h3>
          <div v-for="(r, i) in rules" :key="i" class="settings-form">
            <label
              >Folder or grade
              <input v-model="r.folder" @input="approved = false" /></label
            ><label
              >Rating / 10
              <input
                type="number"
                min="0"
                max="10"
                step=".1"
                :value="r.rating ?? ''"
                @input="
                  r.rating =
                    ($event.target as HTMLInputElement).value === ''
                      ? null
                      : Number(($event.target as HTMLInputElement).value);
                  approved = false;
                " /></label
            ><label
              >Category
              <input v-model="r.category" @input="approved = false" /></label
            ><label
              >Collection
              <input v-model="r.collection" @input="approved = false" /></label
            ><button
              @click="
                rules.splice(i, 1);
                approved = false;
              "
            >
              Remove rule
            </button>
          </div>
          <div class="toolbar">
            <button
              @click="
                rules.push({
                  folder: '',
                  rating: null,
                  category: null,
                  collection: null,
                });
                approved = false;
              "
            >
              Add mapping</button
            ><button :disabled="db.busy" @click="inspect">
              Refresh preview
            </button>
          </div>
          <details>
            <summary>Show matched rows</summary>
            <select
              v-model="ratingPreviewFilter"
              aria-label="Preview rating filter"
            >
              <option value="all">All matched rows</option>
              <option value="proposed">Proposed ratings</option>
              <option value="existing">Existing ratings</option>
              <option value="unrated">Unrated without a proposal</option>
            </select>
            <div class="dense-scroll audit-scroll">
              <table class="dense-table">
                <thead>
                  <tr>
                    <th>Game</th>
                    <th>Original folder</th>
                    <th>Grade</th>
                    <th>New rating</th>
                    <th>Existing rating</th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                    v-for="(r, i) in importPlan.rows.filter(
                      (r) =>
                        ratingPreviewFilter === 'all' ||
                        (ratingPreviewFilter === 'proposed' &&
                          r.newRating !== null) ||
                        (ratingPreviewFilter === 'existing' &&
                          r.existingRating !== null) ||
                        (ratingPreviewFilter === 'unrated' &&
                          r.newRating === null &&
                          r.existingRating === null),
                    )"
                    :key="i"
                  >
                    <td>{{ r.title }}</td>
                    <td>{{ r.folder }}</td>
                    <td>{{ r.grade }}</td>
                    <td>{{ r.newRating ?? "—" }}</td>
                    <td>{{ r.existingRating ?? "—" }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </details>
          <p>
            <label
              ><input type="checkbox" v-model="approved" /> I reviewed the
              import and supplied mappings.</label
            >
          </p>
          <button
            class="primary"
            :disabled="!approved || db.busy"
            @click="importFile"
          >
            Apply import preview
          </button>
        </div>
      </section>
      <section v-if="queue.length" class="panel">
        <h2>Unmatched provider discoveries</h2>
        <p>These identifiers were kept for later catalog matching.</p>
        <p v-for="r in queue.slice(0, 100)" :key="r.provider + r.externalId">
          {{ r.title }} · {{ r.provider }} {{ r.externalId }}
        </p>
      </section>
    </template>
    <BrowserInbox
      v-else-if="section === 'Browser inbox'"
      @select="emit('select', $event)"
    />
    <template v-else-if="section === 'Matches'">
      <section class="panel">
        <h2>Review possible groups</h2>
        <p>
          Provider identities, save namespaces and comparable releases help rank
          suggestions. Confirm the media entry for each group.
        </p>
        <button :disabled="db.busy" @click="compare">Find groups</button>
        <p v-if="scanned && !matches.length">No groups need review.</p>
      </section>
      <details
        class="panel"
        v-for="(row, index) in matches.slice(0, 100)"
        :key="row.evidence + index"
      >
        <summary>
          {{ row.copies[0]?.title }} · {{ row.reason }} ·
          {{ row.copies.length }} copies
        </summary>
        <p>{{ row.evidence }}</p>
        <div class="line" v-for="copy in row.copies" :key="copy.installation">
          <div>
            <button class="quiet" @click="emit('select', copy.media)">
              {{ copy.title }}</button><small class="path"
              >{{ copy.version || "Unknown" }} ·
              {{ displayPath(copy.path) }}</small
            >
          </div>
          <button :disabled="db.busy" @click="group(row, copy.media)">
            Group under this game
          </button>
        </div>
      </details>
    </template>
    <template v-else>
      <section class="panel">
        <h2>Save-only backup destination</h2>
        <p class="path">
          {{
            store?.path ? displayPath(store.path) : "Application data directory"
          }}
          <template v-if="store && !store.available">· unavailable</template>
        </p>
        <p>
          Choose a folder outside the library and save locations. A separate
          drive or a folder managed by your sync client can hold deduplicated
          snapshots.
        </p>
        <button @click="chooseStore">Choose backup folder</button>
      </section>
      <section class="panel">
        <h2>Inventory accessible saves</h2>
        <p>
          Review detected, manual and historical save locations. Recorded
          backups should be verified before cleanup.
        </p>
        <div class="toolbar">
          <button @click="audit" :disabled="db.busy">Inventory saves</button
          ><input
            v-if="inventory"
            v-model="term"
            type="search"
            placeholder="Filter namespaces"
          />
          <select
            v-if="inventory"
            v-model="saveFilter"
            aria-label="Save assignment"
          >
            <option value="all">All save locations</option>
            <option value="unmatched">Unmatched locations</option>
          </select>
        </div>
        <template v-if="inventory"
          ><p>
            {{ sizing(inventory.bytes) }} total ·
            {{ inventory.matched }} matched ·
            {{ inventory.unmatched }} unmatched ·
            {{ inventory.unresolved }} installations with unresolved locations
          </p>
          <section v-if="selectedSave" class="panel">
            <h3>Assign historical saves</h3>
            <p class="path">{{ displayPath(selectedSave.path) }}</p>
            <label
              >Find a game <input v-model="saveQuery" type="search"
            /></label>
            <div v-for="m in saveMatches" :key="m.id" class="line">
              <span>{{ m.title }}</span>
              <button :disabled="db.busy" @click="assignSave(m.id)">
                Link to this game
              </button>
            </div>
            <div class="toolbar">
              <label
                >New game title <input v-model="saveTitle" :maxlength="120"
              /></label>
              <button
                :disabled="db.busy || !saveTitle.trim()"
                @click="assignSave()"
              >
                Keep as save-only game
              </button>
              <button @click="selectedSave = undefined">Cancel</button>
            </div>
          </section>
          <div class="dense-scroll audit-scroll">
            <table class="dense-table">
              <thead>
                <tr>
                  <th>Save location</th>
                  <th>Size</th>
                  <th>Slots</th>
                  <th>Persistent</th>
                  <th>Backup</th>
                  <th>Historical versions</th>
                  <th>Library</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="r in displayInventory" :key="r.path">
                  <td>
                    <details>
                      <summary>{{ lastPart(r.path) }}</summary>
                      <span class="path">{{ displayPath(r.path) }}</span>
                    </details>
                  </td>
                  <td>{{ sizing(r.bytes) }}</td>
                  <td>{{ r.slots }}</td>
                  <td>{{ r.persistent ? "Found" : "—" }}</td>
                  <td>
                    {{
                      r.partial
                        ? "Partial or unavailable"
                        : r.snapshotRecorded
                          ? "Recorded"
                          : "None recorded"
                    }}
                  </td>
                  <td>
                    {{
                      [...new Set(r.versions.map((v) => v.version))].join(
                        ", ",
                      ) || "—"
                    }}
                  </td>
                  <td>
                    <button
                      v-if="r.owners.length === 1"
                      @click="emit('select', r.owners[0]!)"
                    >
                      Open game
                    </button>
                    <small v-else-if="r.owners.length > 1"
                      >Shared location</small
                    >
                    <button
                      v-else-if="
                        !r.partial && r.sources.includes('standard namespace')
                      "
                      @click="reviewSave(r)"
                    >
                      Assign saves
                    </button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-if="inventory.locations.length > 150">
            Filter to review locations beyond the first 150 matches.
          </p></template
        >
      </section>
    </template>
  </section>
</template>
