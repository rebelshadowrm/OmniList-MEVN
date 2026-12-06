<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { open } from "@tauri-apps/plugin-dialog";
import AccountSync from "./AccountSync.vue";
import AppUpdates from "./AppUpdates.vue";
import DeviceSignIn from "./DeviceSignIn.vue";
import StorageSetup from "./StorageSetup.vue";
import StorageReview from "./StorageReview.vue";
import {
  action,
  displayPath,
  lastPart,
  published,
  useLibrary,
  type Directory,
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
  select: [string];
  scan: [string?];
}>();
const db = useLibrary();
const roles = {
  library: "Active library",
  inbox: "Update inbox",
  archive: "Archive",
  downloads: "Downloads",
  backup: "Backup storage",
};
const destination = ref(""),
  plan = ref<
    {
      title: string;
      installation: string;
      source: string;
      root: string;
      warning?: string;
      error?: string;
    }[]
  >([]);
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
const updateRows = computed(() =>
  db.media
    .filter((m) => m.update)
    .sort((a, b) => a.title.localeCompare(b.title)),
);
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
      .map((o) => ({ ...o, media: i.media, title: i.title })),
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
  storage.value = await action("storage");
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
watch(destination, () => (plan.value = []));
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
function bulk() {
  db.run(async () => {
    const root = destination.value;
    const rows: typeof plan.value = [];
    for (const game of props.selection) {
      try {
        const result = await action<{
          source: string;
          root: string;
          warning: string;
        }>("plan", { installation: game.active, root });
        rows.push({ title: game.title, installation: game.active, ...result });
      } catch (e) {
        rows.push({
          title: game.title,
          installation: game.active,
          root,
          source: "",
          error: String(e),
        });
      }
    }
    plan.value = rows;
    return "";
  });
}
function stageBulk() {
  db.run(async () => {
    let count = 0;
    const failures: string[] = [];
    for (const row of plan.value.filter((r) => !r.error)) {
      try {
        await action("stage", {
          installation: row.installation,
          root: row.root,
        });
        count++;
      } catch (e) {
        failures.push(row.title + " · " + String(e));
      }
    }
    plan.value = [];
    await refresh();
    return [count + " copies staged for review.", ...failures].join("\n");
  });
}
</script>
<template>
  <section class="page workspace">
    <div class="page-heading">
      <div>
        <h1>{{ view }}</h1>
        <p v-if="view === 'Updates'">
          {{ updateRows.length }} newer local copies
        </p>
        <p v-if="view === 'Storage'">
          {{ db.directories.length }} registered directories
        </p>
      </div>
    </div>
    <template v-if="view === 'Settings'">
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
      <DeviceSignIn />
      <AccountSync :key="db.accountGeneration" />
    </template>
    <template v-else-if="view === 'Storage'">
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
      <section class="panel">
        <h2>Move selected games</h2>
        <p>{{ selection.length }} selected in Library</p>
        <div class="toolbar">
          <select v-model="destination" aria-label="Destination directory">
            <option value="">Choose a destination</option>
            <option v-for="d in db.directories" :key="d.path" :value="d.path">
              {{ d.name || lastPart(d.path) }}
            </option></select
          ><button :disabled="!selection.length || !destination" @click="bulk">
            Preview moves
          </button>
        </div>
        <div v-for="r in plan" :key="r.installation" class="line">
          <strong>{{ r.title }}</strong><small class="path">{{
            r.error || displayPath(r.source) + " → " + displayPath(r.root)
          }}</small>
        </div>
        <button v-if="plan.some((p) => !p.error)" @click="stageBulk">
          Stage valid moves
        </button>
      </section>
    </template>
    <template v-else-if="view === 'Updates'">
      <section class="panel">
        <h2>Ready on disk</h2>
        <p v-if="!updateRows.length">
          Group local copies to compare installed versions. Ambiguous version
          strings stay in review.
        </p>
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
      </section>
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
          <span>{{ r.title }} · {{ r.kind }} · {{ r.status }}</span
          ><button @click="emit('select', r.media)">Open game</button>
        </div>
      </section>
      <section class="panel">
        <h2>Followed and newer published versions</h2>
        <p
          v-if="!db.media.some((m) => m.followed || m.releaseState === 'newer')"
        >
          Follow a game in its Overview to see release information here.
        </p>
        <div
          v-for="m in db.media
            .filter((m) => m.followed || m.releaseState === 'newer')
            .sort(
              (a, b) =>
                Number(b.releaseState === 'newer') -
                  Number(a.releaseState === 'newer') ||
                (b.rating || 0) - (a.rating || 0),
            )"
          :key="m.id"
          class="line"
        >
          <div>
            <button class="quiet" @click="emit('select', m.id)">
              {{ m.title }}</button><small
              >{{ m.installState }} &middot;
              {{
                m.releaseState === "newer"
                  ? "Newer published release"
                  : m.releaseState === "current"
                    ? "Comparable release checked"
                    : "Release unknown or uncertain"
              }}
              <template v-if="m.playedVersion">
                &middot; played {{ m.playedVersion }}</template
              ></small
            >
          </div>
          <button
            v-if="m.catalog || m.companionLinked"
            @click="
              run('catalog_refresh', { media: m.id }, 'Catalog refreshed.')
            "
          >
            Check published releases
          </button>
        </div>
      </section>
      <section class="panel">
        <h2>Published release data</h2>
        <p v-if="!db.media.some((m) => m.catalog)">
          Link a game to the OmniList catalog to check its publisher and
          provider versions.
        </p>
        <div
          v-for="m in db.media.filter((m) => m.catalog)"
          :key="m.id"
          class="line"
        >
          <span
            >{{ m.title
            }}<small>{{
              published(m)
                .map((r) => r.source + " " + r.version)
                .join(" / ") || "No provider version"
            }}</small></span
          ><button
            @click="
              run('catalog_refresh', { media: m.id }, 'Catalog refreshed.')
            "
          >
            Check releases
          </button>
        </div>
      </section>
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
