<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { action, displayPath, useLibrary } from "./library";
const db = useLibrary();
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
  fileCount: number | null;
}
const candidates = ref<Candidate[]>([]),
  receipts = ref<Receipt[]>([]),
  sizes = ref<Record<string, number>>({});
const reason = ref("suggestions"),
  search = ref(""),
  sort = ref("title"),
  selected = ref<string[]>([]);
const preview = ref<{ rows: Row[]; bytes: number }>(),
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
  eligible.value.some((r) => r.unresolved || !r.saves.length),
);
const space = (n: number | undefined) =>
  n === undefined
    ? "Unmeasured"
    : n >= 1024 ** 3
      ? (n / 1024 ** 3).toFixed(2) + " GiB"
      : n >= 1024 ** 2
        ? (n / 1024 ** 2).toFixed(2) + " MiB"
        : n.toLocaleString() + " B";
async function refresh() {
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
    await refresh();
    return [
      result.rows.length -
        errors.length +
        " copies moved to quarantine. Disk space is still in use.",
      ...errors,
    ].join("\n");
  });
}
function finish(row: Receipt, permanent: boolean) {
  db.run(async () => {
    const result = await action<{ removedBytes?: number }>("finish_removal", {
      id: row.id,
      purge: permanent,
      confirmation: confirmation.value,
    });
    purge.value = undefined;
    confirmation.value = "";
    await refresh();
    return permanent
      ? space(result.removedBytes) + " of logical file data removed."
      : "Installation returned to its original location.";
  });
}
</script>
<template>
  <section class="page workspace">
    <div class="page-heading">
      <div>
        <h1>Cleanup</h1>
        <p>Review copies, protect saves, and free disk space.</p>
      </div>
      <button @click="refresh">Refresh</button>
    </div>
    <section class="panel">
      <h2>Installation candidates</h2>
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
                  :aria-label="'Select ' + r.title"
                  v-model="selected"
                  :value="r.path"
                  @change="clearPreview"
                />
              </td>
              <td>
                <strong>{{ r.title }}</strong>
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
    <section v-if="preview" class="panel">
      <h2>Confirm exact paths</h2>
      <p>
        {{ space(preview.bytes) }} of logical file data eligible for quarantine.
        Quarantine keeps the bytes on the same drive.
      </p>
      <div v-for="r in preview.rows" :key="r.path" class="line">
        <div>
          <strong>{{ r.title || "Blocked installation" }}</strong
          ><small class="path">{{ displayPath(r.path) }}</small
          ><small v-if="r.error">{{ r.error }}</small
          ><template v-else
            ><small>{{ space(r.bytes) }} · {{ r.coverage }}</small>
            <details>
              <summary>{{ r.saves.length }} save locations</summary>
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
      <button
        class="primary"
        :disabled="
          db.busy || !approved || !eligible.length || (needed && !acknowledge)
        "
        @click="quarantine"
      >
        Verify backups and quarantine
      </button>
    </section>
    <section class="panel">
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
            }}</small
          >
        </div>
        <div class="toolbar">
          <button
            v-if="r.state === 'quarantined'"
            :disabled="db.busy"
            @click="finish(r, false)"
          >
            Restore installation</button
          ><button
            v-if="['quarantined', 'purge interrupted'].includes(r.state)"
            @click="
              purge = r;
              confirmation = '';
            "
          >
            Review permanent deletion
          </button>
        </div>
      </div>
    </section>
    <section v-if="purge" class="panel">
      <h2>Permanently delete installation files</h2>
      <p>
        Installation files may be unrecoverable. The application will verify the
        independent save snapshot again.
      </p>
      <p class="path">{{ displayPath(purge.quarantine) }}</p>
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
