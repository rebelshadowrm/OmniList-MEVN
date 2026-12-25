<script setup lang="ts">
import ReleaseEvidence from "./ReleaseEvidence.vue";
import ReleaseReminder from "./ReleaseReminder.vue";
import { computed, onMounted, ref, watch } from "vue";
import { open } from "@tauri-apps/plugin-dialog";
import AccountSync from "./AccountSync.vue";
import AppUpdates from "./AppUpdates.vue";
import DeviceSignIn from "./DeviceSignIn.vue";
import F95Discovery from "./F95Discovery.vue";
import GameLinks from "./GameLinks.vue";
import Cleanup from "./Cleanup.vue";
import PlayEvidence from "./PlayEvidence.vue";
import LibraryTools from "./Reconciliation.vue";
import RatingImport from "./RatingImport.vue";
import StorageSetup from "./StorageSetup.vue";
import StorageReview from "./StorageReview.vue";
import ZipInstall from "./ZipInstall.vue";
import { ratingFor } from "./gameFilters";
import StorageFolder from "./StorageFolder.vue";
import {
  action,
  deferredRelease,
  displayPath,
  lastPart,
  useLibrary,
  type Directory,
  type LibraryAction,
  type Media,
} from "./library";
const props = defineProps<{
  view: string;
  theme: string;
  selection: Media[];
  scan: { running: boolean; visited?: number; detected?: number };
}>();
const emit = defineEmits<{
  theme: [string];
  select: [string, LibraryAction?, string?];
  scan: [string?];
}>();
const db = useLibrary();
const pane = ref("main");
const sections = computed(() => props.view === "Settings"
  ? [["main", "Account & app"], ["folders", "Game folders"], ["import", "Import & recovery"]]
  : props.view === "Storage"
    ? [["main", "Folders & moves"], ["saves", "Saves & backups"], ["cleanup", "Cleanup"]]
    : []);
const roles = {
  library: "Active library",
  inbox: "Update inbox",
  archive: "Archive",
  downloads: "Downloads",
  backup: "Backup storage",
};
const preview = ref<{
  recommendations: { path: string; count: number }[];
  entries: { title: string; path: string; version: string | null }[];
  bounded: boolean;
  method?: string;
  fallbackReason?: string;
  everything?: { helperVersion?: string; ipc: string };
}>();
const historical = ref<
  {
    namespace: string;
    path: string;
    media: string | null;
    evidence: { persistent: boolean; versions: { version: string }[] };
  }[]
>([]);
const storage = ref<{
  volumes: { label: string; capacity: number | null; free: number | null }[];
  directories: Directory[];
  backupBytes: number;
  excluded: string[];
}>();
const windows = navigator.platform.startsWith("Win");
const updateRating = ref("");
const updateTitles = computed(() => db.media
  .filter((m) => (m.accountTracked || m.installed || m.followed) &&
    (!updateRating.value || (m.accountTracked && (ratingFor(m) ?? -1) >= Number(updateRating.value))))
  .sort((a, b) => (ratingFor(b) ?? -1) - (ratingFor(a) ?? -1) || a.title.localeCompare(b.title)));
const updateRows = computed(() =>
  updateTitles.value.filter((m) => m.update),
);
const readyUpdates = computed(() => updateTitles.value.filter((m) => m.updateEvidence?.ready));
const publishedUpdates = computed(() => updateTitles.value.filter((m) => m.releaseState === "newer" && !deferredRelease(m)));
const later = computed(() => updateTitles.value.filter(deferredRelease));
const otherReleaseData = computed(() => updateTitles.value.filter((m) => m.releaseState !== "newer"));
const releaseLabel: Record<string, string> = {
  on_disk: "Published version is available on disk",
  current: "No newer published version",
  uncertain: "Release comparison uncertain",
  unknown: "Published version unknown",
};
type Replacement = {
  from: string;
  to: string;
  version: string | null;
  currentSaves: string[];
  proposedSaves: string[];
  coverage: string;
};
const selectedUpdates = ref<string[]>([]);
const updatePlans = ref<
  {
    title: string;
    installation: string;
    preview?: Replacement;
    error?: string;
  }[]
>([]);
watch(selectedUpdates, () => (updatePlans.value = []));
watch(updateRating, () => (selectedUpdates.value = []));
function previewUpdates() {
  db.run(async () => {
    const results: typeof updatePlans.value = [];
    for (const m of updateRows.value.filter((m) =>
      selectedUpdates.value.includes(m.id),
    )) {
      const installation = m.update!;
      try {
        const preview = await action<Replacement>("local_replacement", {
          installation,
          preview: true,
        });
        results.push({ title: m.title, installation, preview });
      } catch (e) {
        results.push({ title: m.title, installation, error: String(e) });
      }
    }
    updatePlans.value = results;
    return "";
  });
}
function activateUpdates() {
  db.run(async () => {
    let completed = 0;
    const errors: string[] = [];
    for (const item of updatePlans.value.filter((i) => !i.error)) {
      try {
        await action("local_replacement", {
          installation: item.installation,
          preview: false,
          expected: item.preview,
        });
        completed++;
      } catch (e) {
        errors.push(item.title + " / " + String(e));
      }
    }
    selectedUpdates.value = [];
    updatePlans.value = [];
    return [completed + " active installations updated.", ...errors].join("\n");
  });
}
const staged = computed(() =>
  db.entries.flatMap((i) =>
    i.operations
      .filter((o) => ["ready", "staging", "failed"].includes(o.status))
      .map((o) => ({ ...o, media: i.media, installation: i.id, title: i.title })),
  ),
);
const activity = computed(() =>
  db.entries
    .flatMap((e) =>
      e.sessions.map((s) => ({
        ...s,
        title: e.title,
        media: db.entries.find((i) => i.id === e.embeddedIn)?.media || e.media,
      })),
    )
    .sort((a, b) => b.started.localeCompare(a.started))
    .slice(0, 300),
);
function run(op: string, fields: Record<string, unknown>, msg: string) {
  db.run(async () => {
    await action(op, fields);
    if (props.view === "Storage" || props.view === "Settings") await refresh();
    return msg;
  });
}
async function refresh() {
  const generation = db.accountGeneration;
  const result = await action<NonNullable<typeof storage.value>>("storage");
  if (db.accountGeneration === generation) storage.value = result;
}
onMounted(() => {
  if (props.view === "Storage" || props.view === "Settings")
    refresh().catch((e) => (db.message = String(e)));
  if (props.view === "Settings")
    loadSaves().catch((e) => (db.message = String(e)));
});
watch(
  () => [props.view, db.directories],
  () => {
    if (props.view === "Storage" || props.view === "Settings")
      refresh().catch((e) => (db.message = String(e)));
  },
);
function add(path?: string) {
  db.run(async () => {
    const selected = path || (await open({ directory: true }));
    if (!selected) return "";
    await db.addStorage(selected, false);
    if (preview.value) {
      const p = displayPath(selected)
        .toLowerCase()
        .replace(/[\\/]+$/, "");
      const isUnder = (item: { path: string }) => {
        const t = displayPath(item.path).toLowerCase();
        return t === p || t.startsWith(p + "\\") || t.startsWith(p + "/");
      };
      preview.value.recommendations = preview.value.recommendations.filter(
        (r) => !isUnder(r),
      );
      preview.value.entries = preview.value.entries.filter((r) => !isUnder(r));
    }
    return "";
  });
}
function discover(downloads: boolean) {
  db.run(async () => {
    const path = downloads ? null : await open({ directory: true });
    if (!downloads && !path) return "";
    preview.value = await action("discover", path ? { path } : {});
    return "Read-only discovery complete.";
  });
}
function everything(chooseHelper = false) {
  db.run(async () => {
    const path = await open({ directory: true });
    if (!path) return "";
    const helper = chooseHelper
      ? await open({
          filters: [
            { name: "Official Everything CLI (es.exe)", extensions: ["exe"] },
          ],
        })
      : null;
    if (chooseHelper && !helper) return "";
    preview.value = await action("discover_everything", { helper, path });
    return preview.value?.method === "everything"
      ? "Everything preview complete."
      : "Native discovery preview complete.";
  });
}
async function loadSaves() {
  historical.value = await action("save_history");
}
function history() {
  db.run(async () => {
    await loadSaves();
    return historical.value.length
      ? ""
      : "No unmatched save-only history found.";
  });
}
function keepSave(path: string, title: string) {
  db.run(async () => {
    await action("keep_history", { path, title });
    await loadSaves();
    return "Saved as historical media.";
  });
}
function exclude() {
  db.run(async () => {
    const path = await open({ directory: true });
    if (!path) return "";
    await action("set_excluded", { path, excluded: true });
    await refresh();
    return "Folder excluded from future scans.";
  });
}
function gb(value: number | null | undefined) {
  if (value == null) return "Unavailable";
  if (value >= 1024 ** 3) return (value / 1024 ** 3).toFixed(1) + " GB";
  return (value / 1024 ** 2).toFixed(1) + " MB";
}

</script>
<template>
  <section class="page workspace">
    <div class="page-heading">
      <div>
        <h1>{{ view }}</h1>
        <p v-if="view === 'Updates'">
          Ready to play {{ readyUpdates.length }} ·
          Newer published releases without an available installation {{ publishedUpdates.length }} ·
          Queued or failed installation operations {{ staged.length }}
        </p>
        <p v-if="view === 'Storage'">
          {{ db.directories.length }} registered directories
        </p>
      </div>
    </div>
    <div v-if="sections.length" class="tabs toolbar" role="group" :aria-label="view + ' sections'">
      <button v-for="[id, label] of sections" :key="id" :aria-pressed="pane === id"
        :class="{ active: pane === id }" :disabled="db.busy" @click="pane = id">
        {{ label }}
      </button>
    </div>
    <template v-if="view === 'Settings'">
      <template v-if="pane === 'main'">
      <DeviceSignIn />
      <F95Discovery />
      <AppUpdates />
      <section class="panel">
        <h2>Appearance</h2>
        <div class="segmented">
          <button
            v-for="t in ['Dark', 'Light']"
            :key="t"
            :aria-pressed="theme === t.toLowerCase()"
            @click="emit('theme', t.toLowerCase())"
          >
            {{ t }}
          </button>
        </div>
      </section>
      <details class="panel"><summary>Advanced account sync</summary>
        <AccountSync :key="db.accountGeneration" />
      </details>
      </template>
      <template v-else-if="pane === 'folders'">
      <section class="panel">
        <h2>Library directories</h2>
        <StorageSetup settings :key="db.accountGeneration" />
        <div class="toolbar">
          <button :disabled="!db.roots.length" @click="emit('scan')">
            Scan all</button
          ><button @click="exclude">Exclude folder</button>
        </div>
        <div
          v-for="dir in db.directories"
          :key="dir.path"
          class="directory-settings"
        >
          <div>
            <strong>{{ dir.name || lastPart(dir.path) }}</strong><small
              class="path"
              >{{ displayPath(dir.path) }} · {{ dir.state }}</small
            >
          </div>
          <label
            >Name
            <input
              :value="dir.name"
              @change="
                run(
                  'root_settings',
                  {
                    path: dir.path,
                    name: ($event.target as HTMLInputElement).value,
                    role: dir.role,
                  },
                  'Directory name saved.',
                )
              "
          /></label>
          <label
            >Role
            <select
              :value="dir.role"
              @change="
                run(
                  'root_settings',
                  {
                    path: dir.path,
                    name: dir.name,
                    role: ($event.target as HTMLSelectElement).value,
                  },
                  'Directory role saved.',
                )
              "
            >
              <option v-for="(label, key) in roles" :value="key" :key="key">
                {{ label }}
              </option>
            </select></label
          ><button @click="emit('scan', dir.path)">Scan directory</button>
        </div>
        <div v-for="p in storage?.excluded" :key="p" class="line">
          <span class="path">Excluded · {{ displayPath(p) }}</span
          ><button
            @click="
              run(
                'set_excluded',
                { path: p, excluded: false },
                'Exclusion removed.',
              )
            "
          >
            Remove exclusion
          </button>
        </div>
      </section>
      <section class="panel">
        <h2>Discover games and saves</h2>
        <div class="toolbar">
          <button @click="discover(false)">Preview a directory</button
          ><button @click="discover(true)">Preview Downloads</button
          ><button @click="history">Inventory historical saves</button
          ><button v-if="windows" @click="everything()">
            Preview with Everything</button
          ><button v-if="windows" @click="everything(true)">
            Use portable es.exe
          </button>
        </div>
        <template v-if="preview"
          ><p>
            {{ preview.entries.length }} uncovered installations{{
              preview.bounded ? " in the bounded preview" : ""
            }}
          </p>
          <p v-if="preview.fallbackReason">
            Using native discovery. {{ preview.fallbackReason }}
            <template v-if="preview.everything?.helperVersion">
              ES {{ preview.everything.helperVersion }}.</template
            >
          </p>
          <div class="line" v-for="r in preview.recommendations" :key="r.path">
            <span class="path"
              >{{ displayPath(r.path) }} · {{ r.count }} installations</span
            ><button @click="add(r.path)">Register directory</button>
          </div>
          <details v-if="preview.entries.length">
            <summary>Show detected games</summary>
            <p v-for="r in preview.entries" :key="r.path">
              {{ r.title }} · {{ r.version || "Unknown" }} ·
              {{ displayPath(r.path) }}
            </p>
          </details></template
        >
        <div v-if="historical.length" class="history-list">
          <h3>Save-only discoveries</h3>
          <p>
            Historical evidence from save files. A playable installation may be
            unavailable.
          </p>
          <div v-for="s in historical" :key="s.path" class="line">
            <div>
              <strong>{{ s.namespace }}</strong><small
                >{{ s.evidence.persistent ? "Persistent data · " : ""
                }}{{
                  [...new Set(s.evidence.versions.map((x) => x.version))].join(
                    ", ",
                  ) || "No version evidence"
                }}</small
              >
            </div>
            <details>
              <summary>Location</summary>
              <p class="path">{{ displayPath(s.path) }}</p>
              <button v-if="!s.media" @click="keepSave(s.path, s.namespace)">
                Keep as save-only game</button
              ><button v-else @click="emit('select', s.media)">
                Open game
              </button>
            </details>
          </div>
        </div>
      </section>
      </template>
      <template v-else>
        <RatingImport />
        <GameLinks recovery />
        <details class="panel">
          <summary>Restore local classifications from an old export</summary>
          <LibraryTools section="import" @select="(...args) => emit('select', args[0], args[1], args[2])" />
        </details>
      </template>
    </template>
    <template v-else-if="view === 'Storage'">
      <section v-if="Object.keys(db.storageWarnings).length" class="panel" role="status">
        <h2>Folders to check</h2>
        <p v-for="(warning, path) of db.storageWarnings" :key="path">
          <strong>{{ displayPath(String(path)) }}</strong> · {{ warning }}
        </p>
      </section>
      <Cleanup v-if="pane === 'cleanup'" />
      <template v-else-if="pane === 'saves'">
        <LibraryTools section="saves" @select="(...args) => emit('select', args[0], args[1], args[2])" />
        <details class="panel">
          <summary>Check which games have save files</summary>
          <p>See which saves count as evidence of play and which folders need a decision.</p>
          <PlayEvidence @select="emit('select', $event)" />
        </details>
      </template>
      <template v-else>
      <ZipInstall
        :key="'zip-' + db.accountGeneration"
        :directories="storage?.directories"
        @select="(media, installation) => emit('select', media, 'installations', installation)"
      />
      <StorageFolder
        :key="db.accountGeneration"
        :directories="storage?.directories"
        :initial="selection"
        @review="(media, installation) => emit('select', media, 'installations', installation)"
      />
      <details class="panel">
        <summary>Advanced storage review</summary>
        <StorageReview />
        <div class="volume-grid">
          <section v-for="v in storage?.volumes" :key="v.label" class="panel">
            <h2>{{ displayPath(v.label) }}</h2>
            <progress
              v-if="v.capacity && v.free !== null"
              :value="v.capacity - v.free"
              :max="v.capacity"
            ></progress>
            <p>{{ gb(v.free) }} free of {{ gb(v.capacity) }}</p>
          </section>
        </div>
        <section class="panel">
          <h2>Registered directories</h2>
          <p>{{ gb(storage?.backupBytes) }} of verified snapshot payloads</p>
          <div v-for="dir in storage?.directories" :key="dir.path" class="line">
            <div>
              <strong>{{ dir.name || lastPart(dir.path) }}</strong><small
                class="path"
                >{{ displayPath(dir.path) }} ·
                {{ roles[dir.role as keyof typeof roles] }}</small
              ><small
                >{{ dir.installed }} installations · {{ dir.pending }} staged ·
                {{
                  dir.measurement
                    ? gb(dir.measurement.bytes) +
                      " game files / " +
                      gb(dir.measurement.retainedBytes) +
                      " retained" +
                      (dir.measurement.partial ? " (partial)" : "")
                    : "Size unmeasured"
                }}<template v-if="dir.quarantineBytes">
                  &middot; {{ gb(dir.quarantineBytes) }} in quarantine</template
                ></small
              >
            </div>
            <button
              @click="
                run('measure_storage', { path: dir.path }, 'Directory measured.')
              "
            >
              Measure size
            </button>
          </div>
        </section>
      </details>
      </template>
    </template>
    <template v-else-if="view === 'Updates'">
      <label class="toolbar">
        Minimum OmniList account rating
        <select v-model="updateRating">
          <option value="">Any rating</option>
          <option value="0">Any rated game</option>
          <option value="7">7 or higher</option>
          <option value="8">8 or higher</option>
          <option value="9">9 or higher</option>
        </select>
      </label>
      <section class="panel">
        <h2>Ready to play on disk</h2>
        <p v-if="!readyUpdates.length">No playable copy with a verified version newer than the recorded played version.</p>
        <div v-for="m in readyUpdates" :key="m.id" class="line">
          <div>
            <strong>{{ m.title }}</strong>
            <ReleaseEvidence :game="m" />
            <small>No Desktop launch recorded for this copy<template v-if="m.releaseState === 'on_disk'"> &middot; Published version on disk</template></small>
          </div>
          <button @click="emit('select', m.id, 'installations', m.updateEvidence!.ready!.installation)">Open installed copy</button>
        </div>
      </section>
      <section class="panel">
        <h2>Newer published releases without an available installation</h2>
        <p v-if="!publishedUpdates.length">{{ later.length ? "All confirmed updates are in Later." : "No newer published release confirmed to need an installation." }}</p>
        <div v-for="m in publishedUpdates" :key="m.id" class="line">
          <div>
            <strong>{{ m.title }}</strong>
            <ReleaseEvidence :game="m" />
            <ReleaseReminder :game="m" />
          </div>
          <button @click="emit('select', m.id)">Open release details</button>
        </div>
      </section>
      <details v-if="later.length" class="panel">
        <summary>Later · Skipped and snoozed releases ({{ later.length }})</summary>
        <p>Only this release is set aside on this device. A different version will appear in Updates.</p>
        <div v-for="m in later" :key="m.id" class="line">
          <div>
            <strong>{{ m.title }}</strong>
            <ReleaseEvidence :game="m" />
            <ReleaseReminder :game="m" />
          </div>
          <button @click="emit('select', m.id)">Open release details</button>
        </div>
      </details>
      <details class="panel">
        <summary>Local replacement review ({{ updateRows.length }})</summary>
        <p v-if="!updateRows.length">No newer comparable copy is available to replace the active installation.</p>
        <div v-if="updateRows.length" class="toolbar">
          <button :disabled="!selectedUpdates.length" @click="previewUpdates">
            Preview selected replacements
          </button>
        </div>
        <div v-for="m in updateRows" :key="m.id" class="line">
          <label
            ><input type="checkbox" v-model="selectedUpdates" :value="m.id" />
            <strong>{{ m.title }}</strong><small
              >{{ m.version || "Unknown" }} →
              {{ db.entries.find((e) => e.id === m.update)?.version }}</small
            ></label
          ><button @click="emit('select', m.id)">Review replacement</button>
        </div>
      </details>
      <section v-if="updatePlans.length" class="panel">
        <h2>Replacement preview</h2>
        <p>Back up known saves and retain both local copies.</p>
        <details v-for="r in updatePlans" :key="r.installation">
          <summary>
            <strong>{{ r.title }}</strong> &middot;
            {{ r.error || r.preview?.version || "Unknown version" }}
          </summary>
          <template v-if="r.preview">
            <p class="path">Current {{ displayPath(r.preview.from) }}</p>
            <p class="path">Proposed {{ displayPath(r.preview.to) }}</p>
            <p class="path">
              Current saves
              {{
                r.preview.currentSaves.map(displayPath).join(" / ") ||
                "None observed"
              }}
            </p>
            <p class="path">
              Proposed saves
              {{
                r.preview.proposedSaves.map(displayPath).join(" / ") ||
                "None observed"
              }}
            </p>
            <p>{{ r.preview.coverage }}</p>
          </template>
        </details>
        <button
          class="primary"
          v-if="updatePlans.some((p) => !p.error)"
          :disabled="db.busy"
          @click="activateUpdates"
        >
          Back up known saves and activate selected
        </button>
        <button @click="updatePlans = []">Cancel</button>
      </section>
      <section class="panel">
        <h2>Installation queue</h2>
        <p v-if="!staged.length">No pending installation operations.</p>
        <div class="line" v-for="r in staged" :key="r.id">
          <span>{{ r.title }} · {{ r.kind }} · {{ r.status === "ready" ? "Staged, awaiting activation" : r.status }}</span
          ><button @click="emit('select', r.media, 'installations', r.installation)">Review installation</button>
        </div>
      </section>
      <details class="panel">
        <summary>Other published release information ({{ otherReleaseData.length }})</summary>
        <p v-if="!otherReleaseData.length">No other games match this view.</p>
        <div v-for="m in otherReleaseData" :key="m.id" class="line">
          <div>
            <button class="quiet" @click="emit('select', m.id)">{{ m.title }}</button>
            <ReleaseEvidence :game="m" />
            <small>{{ m.updateEvidence?.distinctInstallments ? "Separate installments need review" : releaseLabel[m.releaseState] }}
              <template v-if="m.updateEvidence?.publishedVersion"> &middot; {{ m.updateEvidence.publishedVersion }}</template>
              <template v-if="m.followed"> &middot; Followed</template>
            </small>
          </div>
          <button v-if="m.catalog || m.companionLinked"
            @click="run('catalog_refresh', { media: m.id }, 'Latest available OmniList catalog data loaded.')">
            Reload catalog release data
          </button>
        </div>
      </details>
    </template>
    <template v-else>
      <section class="panel">
        <h2>Recent game sessions</h2>
        <p v-if="!activity.length">
          Launch a game to start recording activity.
        </p>
        <div v-for="s in activity" :key="s.id" class="line">
          <div>
            <button class="quiet" @click="emit('select', s.media)">
              {{ s.title }}</button><small
              >{{ s.started }} UTC ·
              {{
                s.seconds !== null ? s.seconds + " sec confirmed" : s.state
              }}</small
            ><small v-if="s.backup">{{
              s.backup.startsWith("Verified ") ? "Verified backup" : s.backup
            }}</small>
          </div>
        </div>
      </section>
    </template>
  </section>
</template>
