<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { action, displayPath, lastPart, useLibrary } from "./library";
type Volume = {
  label: string;
  free: number | null;
  current: number;
  incoming: number;
  staging: number;
  rollback: number;
  peak: number;
  fits: boolean | null;
};
type Review = {
  classification: string;
  volumes: Volume[];
  rollback: {
    path: string;
    bytes: number | null;
    review: boolean;
    role: string;
  }[];
  incompleteRollbackMeasurement: boolean;
  retainedTargetBytes: number;
  retentionBudgetBelowCurrent: boolean;
  saveState: string;
  currentSaveLocations: string[];
  incomingSaveLocations: string[];
};
const db = useLibrary();
const chosen = ref(""),
  current = ref(""),
  incoming = ref(""),
  destination = ref("");
const minimumRating = ref<number | "">(""),
  titleQuery = ref("");
const policy = ref("all"),
  copies = ref(1),
  budget = ref(20),
  verify = ref(false);
const review = ref<Review>();
const games = computed(() =>
  db.media
    .filter(
      (m) =>
        m.installations.length > 1 &&
        (minimumRating.value === "" ||
          (m.rating !== null && m.rating >= minimumRating.value)) &&
        m.title.toLowerCase().includes(titleQuery.value.toLowerCase()),
    )
    .slice(0, 100),
);
const options = computed(() => {
  const game = db.media.find((m) => m.id === chosen.value);
  return db.entries.filter(
    (e) => e.available && game?.installations.includes(e.id),
  );
});
watch(chosen, () => {
  current.value = db.media.find((m) => m.id === chosen.value)?.active || "";
  incoming.value = "";
});
watch(
  [current, incoming, destination, policy, copies, budget, verify],
  () => (review.value = undefined),
);

const size = (bytes: number | null) =>
  bytes === null
    ? "Unknown"
    : bytes >= 1024 ** 3
      ? (bytes / 1024 ** 3).toFixed(2) + " GiB"
      : bytes >= 1024 ** 2
        ? (bytes / 1024 ** 2).toFixed(2) + " MiB"
        : bytes.toLocaleString() + " B";
const saveLabels: Record<string, string> = {
  verified_snapshot: "Independent snapshot verified",
  snapshot_unavailable_or_invalid: "Independent snapshot could not be verified",
  snapshot_missing_locations:
    "Verified snapshot omits some known save locations",
  independent_snapshot_needed: "Independent snapshot needed",
};
function measure() {
  db.run(async () => {
    review.value = await action("storage_review", {
      current: current.value,
      incoming: incoming.value,
      destination: destination.value || null,
      verify_duplicate: verify.value,
      policy:
        policy.value === "latest"
          ? { mode: "latest", copies: copies.value }
          : policy.value === "budget"
            ? { mode: "budget", bytes: Math.floor(budget.value * 1024 ** 3) }
            : { mode: "all" },
    });
    return "";
  });
}
</script>

<template>
  <section class="panel">
    <h2>Preview duplicate or replacement storage</h2>
    <p>
      Compare two confirmed copies. Retention choices only mark older copies for
      review. The current copy is always kept for rollback.
    </p>
    <div class="toolbar">
      <input
        v-model="titleQuery"
        type="search"
        placeholder="Find a game with multiple copies"
        aria-label="Find a game"
      />
      <label
        >Minimum rating
        <input
          v-model.number="minimumRating"
          type="number"
          min="0"
          max="10"
          step=".1"
      /></label>
      <select v-model="chosen" aria-label="Game to compare">
        <option value="">Choose a game</option>
        <option v-for="m in games" :key="m.id" :value="m.id">
          {{ m.title }}{{ m.rating === null ? "" : " · " + m.rating + "/10" }}
        </option>
      </select>
    </div>
    <template v-if="chosen">
      <div class="settings-form">
        <label
          >Current copy
          <select v-model="current">
            <option value="">Choose a copy</option>
            <option v-for="e in options" :key="e.id" :value="e.id">
              {{ e.version || "Unknown" }} · {{ lastPart(e.path) }}
            </option>
          </select>
        </label>
        <label
          >Incoming copy
          <select v-model="incoming">
            <option value="">Choose a copy</option>
            <option
              v-for="e in options.filter((e) => e.id !== current)"
              :key="e.id"
              :value="e.id"
            >
              {{ e.version || "Unknown" }} · {{ lastPart(e.path) }}
            </option>
          </select>
        </label>
        <label
          >Staging destination
          <select v-model="destination">
            <option value="">Compare using the existing copy in place</option>
            <option v-for="d in db.directories" :key="d.path" :value="d.path">
              {{ d.name || d.path }}
            </option>
          </select>
        </label>
        <label
          >Rollback policy
          <select v-model="policy">
            <option value="all">Keep all</option>
            <option value="latest">Preview latest N copies</option>
            <option value="budget">Preview a size budget</option>
          </select>
        </label>
        <label v-if="policy === 'latest'"
          >Rollback copies
          <input v-model.number="copies" type="number" min="1" step="1"
        /></label>
        <label v-if="policy === 'budget'"
          >Retention budget (GiB)
          <input v-model.number="budget" type="number" min="0" step=".1"
        /></label>
      </div>
      <p>
        <label
          ><input v-model="verify" type="checkbox" /> Hash both trees to confirm
          duplicates with matching sizes</label
        >
      </p>
      <button
        :disabled="
          db.busy ||
          !current ||
          !incoming ||
          current === incoming ||
          (policy === 'latest' && (!Number.isInteger(copies) || copies < 1)) ||
          (policy === 'budget' && (!Number.isFinite(budget) || budget < 0))
        "
        @click="measure"
      >
        Measure storage preview
      </button>
    </template>
    <template v-if="review">
      <p>
        {{ review.classification.replaceAll("_", " ") }} ·
        {{ saveLabels[review.saveState] || review.saveState }}
      </p>
      <p>
        Peak includes the current and incoming copies already on disk, retained
        rollback copies, and any new staging copy. The free-space check compares
        available space with the additional staging bytes.
      </p>
      <div class="dense-scroll">
        <table class="dense-table">
          <thead>
            <tr>
              <th>Volume</th>
              <th>Current</th>
              <th>Incoming</th>
              <th>Staging</th>
              <th>Retained</th>
              <th>Peak</th>
              <th>Free</th>
              <th>Staging fit</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in review.volumes" :key="r.label">
              <td>{{ r.label }}</td>
              <td>{{ size(r.current) }}</td>
              <td>{{ size(r.incoming) }}</td>
              <td>{{ size(r.staging) }}</td>
              <td>{{ size(r.rollback) }}</td>
              <td>{{ size(r.peak) }}</td>
              <td>{{ size(r.free) }}</td>
              <td>
                {{
                  r.fits === null
                    ? "Unknown"
                    : r.fits
                      ? "Fits by logical size"
                      : "Insufficient space"
                }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p>Rollback target {{ size(review.retainedTargetBytes) }}.</p>
      <p v-if="review.retentionBudgetBelowCurrent">
        The current copy exceeds the budget and is kept for rollback.
      </p>
      <p v-if="review.incompleteRollbackMeasurement">
        Some retained copies could not be measured. Peak and retention totals
        may be incomplete.
      </p>
      <div class="line" v-for="r in review.rollback" :key="r.path">
        <small class="path">{{ displayPath(r.path) }}</small>
        <span
          >{{ size(r.bytes) }} ·
          {{
            r.review
              ? "Review separately in Cleanup"
              : r.role === "current_after_switch"
                ? "Rollback after switch"
                : r.role
          }}</span
        >
      </div>
      <details>
        <summary>Save locations</summary>
        <p>
          Snapshots protect the bytes recorded when they were created. Recheck
          live saves before any future change.
        </p>
        <p class="path">
          Current
          {{
            review.currentSaveLocations.map(displayPath).join(" · ") ||
            "None observed"
          }}
        </p>
        <p class="path">
          Incoming
          {{
            review.incomingSaveLocations.map(displayPath).join(" · ") ||
            "None observed"
          }}
        </p>
      </details>
    </template>
  </section>
</template>
