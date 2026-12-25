<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { action, displayPath, useLibrary } from "./library";
const db = useLibrary();
const props = defineProps<{ copy?: { id: string; path: string } }>();
const emit = defineEmits<{ close: [] }>();
interface Candidate {
  installation: string;
  path: string;
  title: string;
  reason: string;
  retained: boolean;
  rating: number | null;
  playedVersion: string | null;
  version: string | null;
  coverage: string;
  previousSnapshots?: number;
  accountTracked: boolean;
}
interface Row {
  installation: string;
  path: string;
  title: string;
  target: string;
  retained: boolean;
  bytes: number;
  saves: string[];
  coverage: string;
  unresolved: boolean;
  review: string;
  saveFiles: number;
  copies: string[];
  archive: boolean;
  account?: {
    rating: number | null;
    status: string;
    playedVersion: string | null;
    lastPlay: string | null;
    notes: boolean;
    events: number;
  };
  error?: string;
}
interface Receipt {
  id: string;
  title: string;
  path: string;
  quarantine: string;
  state: string;
  bytes: number;
  snapshot: string | null;
  recovery?: string | null;
  fileCount: number | null;
  review?: string;
  archive?: boolean;
}
const candidates = ref<Candidate[]>([]),
  receipts = ref<Receipt[]>([]),
  sizes = ref<Record<string, number>>({});
const reason = ref("suggestions"),
  search = ref(""),
  sort = ref("title"),
  selected = ref<string[]>([]);
const preview = ref<{ rows: Row[]; bytes: number }>(),
  acceptReplacement = ref(false),
  approved = ref(false),
  acknowledge = ref(false);
const purge = ref<Receipt>(),
  confirmation = ref("");
const page = ref(0),
  pageSize = 50;
const rows = computed(() => {
  const term = search.value.trim().toLocaleLowerCase();
  return candidates.value
    .filter(
      (r) =>
        (reason.value === "all" ||
          (reason.value === "suggestions"
            ? r.reason !== "Explicit selection"
            : r.reason === reason.value)) &&
        r.title.toLocaleLowerCase().includes(term),
    )
    .sort((a, b) => {
      if (sort.value === "size")
        return (
          (sizes.value[b.path] ?? -1) - (sizes.value[a.path] ?? -1) ||
          a.title.localeCompare(b.title)
        );
      if (sort.value === "rating")
        return (
          (b.rating ?? -1) - (a.rating ?? -1) || a.title.localeCompare(b.title)
        );
      return a.title.localeCompare(b.title);
    });
});
const visible = computed(() =>
  rows.value.slice(page.value * pageSize, (page.value + 1) * pageSize),
);
const reasons = computed(() => [
  ...new Set(candidates.value.map((r) => r.reason)),
]);
const eligible = computed(
  () => preview.value?.rows.filter((r) => !r.error) || [],
);
const needed = computed(() =>
  eligible.value.some((r) => r.unresolved || !r.saveFiles),
);
const retained = computed(() => eligible.value.some(r => r.retained));
const space = (n: number | undefined) =>
  n === undefined
    ? "Unmeasured"
    : n >= 1024 ** 3
      ? (n / 1024 ** 3).toFixed(2) + " GiB"
      : n >= 1024 ** 2
        ? (n / 1024 ** 2).toFixed(2) + " MiB"
        : n.toLocaleString() + " B";
async function refresh() {
  if (props.copy) {
    const selections = [{ installation:props.copy.id, path:props.copy.path, retained:false, archive:true }];
    preview.value = await action("removal_preview", { selections });
    return;
  }
  [candidates.value, receipts.value] = await Promise.all([
    action<Candidate[]>("cleanup_candidates"),
    action<Receipt[]>("removal_history"),
  ]);
}
onMounted(() => refresh().catch((e) => (db.message = String(e))));
function clearPreview() {
  preview.value = undefined;
  approved.value = false;
  acknowledge.value = false;
  acceptReplacement.value = false;
}
function measure() {
  db.run(async () => {
    clearPreview();
    const selections = candidates.value
      .filter((r) => selected.value.includes(r.path))
      .map((r) => ({
        installation: r.installation,
        path: r.path,
        retained: r.retained,
        archive: true,
      }));
    preview.value = await action("removal_preview", { selections });
    for (const row of eligible.value) {
      sizes.value[row.path] = row.bytes;
    }
    return "";
  });
}
function quarantine() {
  db.run(async () => {
    const selections = eligible.value.map((r) => ({
      installation: r.installation,
      path: r.path,
      retained: r.retained,
      archive: r.archive,
      review: r.review,
      accept_replacement: r.retained && acceptReplacement.value,
    }));
    const result = await action<{ rows: { path: string; error?: string }[] }>(
      "quarantine",
      { selections, approved: approved.value, acknowledge: acknowledge.value },
    );
    const errors = result.rows
      .filter((r) => r.error)
      .map((r) => displayPath(r.path) + " — " + r.error);
    clearPreview();
    selected.value = [];
    if (props.copy) emit("close");
    else await refresh();
    const moved = result.rows.length - errors.length;
    return [
      moved + (moved === 1 ? " copy" : " copies") + " moved to quarantine. Disk space is still in use.",
      ...errors,
    ].join("\n");
  });
}
function reviewPurge(row: Receipt) {
  db.run(async () => {
    purge.value = undefined;
    confirmation.value = "";
    const checked = await action<Receipt>("purge_preview", { id: row.id });
    purge.value = { ...row, ...checked };
    return "";
  });
}
function finish(row: Receipt, permanent: boolean) {
  db.run(async () => {
    const result = await action<{ removedBytes?: number; freeSpaceDelta?: number }>("finish_removal", {
      id: row.id,
      purge: permanent,
      confirmation: confirmation.value,
      review: permanent ? row.review : undefined,
    });
    purge.value = undefined;
    confirmation.value = "";
    await refresh();
    return permanent
      ? space(result.removedBytes) + " of logical file data removed." +
        (typeof result.freeSpaceDelta === "number" ? " Volume free space changed by " + result.freeSpaceDelta.toLocaleString() + " B." : "")
      : "Installation returned to its original location.";
  });
}
</script>
<template>
  <section :class="copy ? 'copy-cleanup' : 'page workspace'">
    <div v-if="copy" class="toolbar">
      <strong>Review this installation</strong>
      <button @click="emit('close')" :disabled="db.busy">Cancel</button>
    </div>
    <template v-else>
    <div class="page-heading">
      <div>
    <h2>Cleanup</h2>
        <p>Review copies, protect saves, and free disk space.</p>
      </div>
      <button @click="refresh">Refresh</button>
    </div>
    <section class="panel">
      <h2>Installation candidates</h2>
      <p>Desktop checks the Website record and play history before moving or deleting files.
        Link the exact game first. Quarantine saves a verified snapshot and recovers its files into a separate folder.</p>
      <div class="toolbar">
        <input
          type="search"
          v-model="search"
          placeholder="Search by title"
          aria-label="Search cleanup titles"
          @input="page = 0"
        /><select
          v-model="reason"
          aria-label="Cleanup reason"
          @change="page = 0"
        >
          <option value="suggestions">Suggested copies</option>
          <option value="all">All installations</option>
          <option v-for="r in reasons" :key="r">{{ r }}</option></select
        ><select v-model="sort" aria-label="Sort cleanup candidates">
          <option value="title">Title</option>
          <option value="size">Measured size</option>
          <option value="rating">Rating</option>
        </select>
      </div>
      <div class="dense-scroll">
        <table class="dense-table">
          <thead>
            <tr>
              <th>
                <input
                  type="checkbox"
                  aria-label="Select visible installations"
                  :checked="
                    visible.length > 0 &&
                    visible.every((r) => selected.includes(r.path))
                  "
                  @change="
                    selected = ($event.target as HTMLInputElement).checked
                      ? [
                          ...new Set([
                            ...selected,
                            ...visible.map((r) => r.path),
                          ]),
                        ]
                      : selected.filter(
                          (p) => !visible.some((r) => r.path === p),
                        );
                    clearPreview();
                  "
                />
              </th>
              <th>Game</th>
              <th>Rating</th>
              <th>Played</th>
              <th>Installed</th>
              <th>Size</th>
              <th>Saves</th>
              <th>Reason</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in visible" :key="r.path">
              <td>
                <input
                  type="checkbox"
                  :aria-label="'Select ' + r.title + ' · ' + (r.version || 'Unknown version') + ' · ' + displayPath(r.path)"
                  v-model="selected"
                  :value="r.path"
                  @change="clearPreview"
                />
              </td>
              <td>
                <strong>{{ r.title }}</strong>
                <small class="path">{{ displayPath(r.path) }}</small>
                <small>{{ r.accountTracked ? 'Account tracking' : 'Local copy' }}</small>
              </td>
              <td>{{ r.rating ?? "—" }}</td>
              <td>{{ r.playedVersion || "—" }}</td>
              <td>{{ r.version || "Unknown" }}</td>
              <td>{{ space(sizes[r.path]) }}</td>
              <td>
                {{
                  r.coverage.includes("unresolved")
                    ? "Review needed"
                    : r.previousSnapshots
                      ? "Snapshot recorded"
                      : "Verify first"
                }}
              </td>
              <td>{{ r.reason }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-if="!rows.length">No installations match this view.</p>
      <div class="toolbar">
        <button :disabled="page === 0" @click="page--">Previous</button
        ><button
          :disabled="(page + 1) * pageSize >= rows.length"
          @click="page++"
        >
          Next</button
        ><span>{{ rows.length }} results · {{ selected.length }} selected</span
        ><button
          :disabled="db.busy || !selected.length || selected.length > 250"
          @click="measure"
        >
          Measure and preview</button
        ><button
          :disabled="!selected.length"
          @click="
            selected = [];
            clearPreview();
          "
        >
          Clear
        </button>
      </div>
    </section>
    </template>
    <section v-if="preview" class="panel">
      <h2>Confirm exact paths</h2>
      <p>
        {{ space(preview.bytes) }} of logical file data eligible for quarantine.
        Quarantine frees 0 bytes. The verified save recovery uses additional space in this profile.
      </p>
      <div v-for="r in preview.rows" :key="r.path" class="line">
        <div>
          <strong>{{ r.title || "Blocked installation" }}</strong
          ><small class="path">{{ displayPath(r.path) }}</small
          ><small v-if="r.error">{{ r.error }}</small
          ><template v-else
            ><small>{{ space(r.bytes) }} · {{ r.coverage }}</small>
            <small v-if="r.target !== r.path" class="path">Entire package · {{ displayPath(r.target) }}</small>
            <small v-if="r.account">Website verified · {{ r.account.status }} ·
              {{ r.account.rating == null ? 'Unrated' : r.account.rating + '/10' }} ·
              {{ r.account.events }} history {{ r.account.events === 1 ? 'event' : 'events' }} · Last play {{ r.account.lastPlay || 'unknown' }} ·
              Played version {{ r.account.playedVersion || 'unknown' }} ·
              {{ r.account.notes ? 'Private notes saved' : 'No account notes' }}</small>
            <small v-else>Local cleanup only</small>
            <details v-if="r.copies.length">
              <summary>{{ r.copies.length }} other {{ r.copies.length === 1 ? "copy" : "copies" }}</summary>
              <p v-for="copy in r.copies" :key="copy" class="path">{{ displayPath(copy) }}</p>
            </details>
            <details>
              <summary>{{ r.saveFiles }} {{ r.saveFiles === 1 ? "file" : "files" }} in {{ r.saves.length }} save {{ r.saves.length === 1 ? "location" : "locations" }}</summary>
              <p v-for="s in r.saves" :key="s" class="path">
                {{ displayPath(s) }}
              </p>
            </details></template
          >
        </div>
      </div>
      <p>
        <label
          ><input type="checkbox" v-model="approved" /> I reviewed these exact
          paths and closed the games.</label
        >
      </p>
      <p v-if="needed">
        <label
          ><input type="checkbox" v-model="acknowledge" /> I reviewed unresolved
          or absent save locations and accept the remaining uncertainty.</label
        >
      </p>
      <p v-if="retained">
        <label><input type="checkbox" v-model="acceptReplacement" />
          I loaded a real save successfully or explicitly accept the replacement without that check.
          I understand rollback requires restoring the previous folder.</label>
      </p>
      <button
        class="primary"
        :disabled="
          db.busy || !approved || !eligible.length || (needed && !acknowledge) || (retained && !acceptReplacement)
        "
        @click="quarantine"
      >
        Verify backups and quarantine
      </button>
    </section>
    <section v-if="!copy" class="panel">
      <h2>Quarantine and removal history</h2>
      <p v-if="!receipts.length">No cleanup operations recorded.</p>
      <div v-for="r in receipts" :key="r.id" class="line">
        <div>
          <strong>{{ r.title }}</strong
          ><small class="path">{{ displayPath(r.path) }}</small
          ><small
            >{{ r.state }} · {{ space(r.bytes) }} ·
            {{
              r.snapshot
                ? (r.fileCount ?? 0) + " files in snapshot"
                : "No backup receipt"
            }}</small>
          <small v-if="r.recovery" class="path">Verified recovery · {{ displayPath(r.recovery) }}</small>
        </div>
        <div class="toolbar">
          <button
            v-if="r.state === 'quarantined'"
            :disabled="db.busy"
            @click="finish(r, false)"
          >
            Restore installation</button
          ><button
            v-if="r.state === 'quarantined'"
            :disabled="db.busy"
            @click="reviewPurge(r)"
          >
            Review permanent deletion
          </button>
        </div>
      </div>
    </section>
    <section v-if="!copy && purge" class="panel">
      <h2>Permanently delete installation files</h2>
      <p>
        Installation files may be unrecoverable. The application will verify the
        independent save snapshot again.
      </p>
      <p class="path">{{ displayPath(purge.quarantine) }}</p>
      <p>Expected removal · {{ space(purge.bytes) }} of logical file data. Actual space recovered can differ.</p>
      <p>{{ purge.fileCount }} verified save files ·
        {{ purge.archive ? "Website history verified" : "Local cleanup only" }}</p>
      <label
        >Type PERMANENTLY DELETE
        <input
          v-model="confirmation"
          aria-label="Permanent deletion confirmation"
      /></label>
      <div class="toolbar">
        <button @click="purge = undefined">Cancel</button
        ><button
          class="danger"
          :disabled="db.busy || confirmation !== 'PERMANENTLY DELETE'"
          @click="finish(purge, true)"
        >
          Permanently delete and reclaim space
        </button>
      </div>
    </section>
  </section>
</template>
