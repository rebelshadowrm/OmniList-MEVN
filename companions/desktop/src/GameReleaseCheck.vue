<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { action, useLibrary } from "./library";

type Source = { provider: string; state: string; terminal: boolean; retryAt?: string; lastGood?: { currentVersion: string | null } };
type Row = { gameId: string; state: string; sources: Source[] };
type Check = { automatic: boolean; nextCheck: number; pending: boolean; paused: boolean; nextAttempt?: number; titles: Record<string, string>; jobs: { state: string; gameIds: string[]; receipt?: { rows: Row[] } }[] };

const props = defineProps<{ visible: boolean }>();
const db = useLibrary();
const generation = db.accountGeneration;
const check = ref<Check>();
const error = ref("");
const busy = ref(false);
let timer: number | undefined;
let active = true;
const labels: Record<string, string> = {
  queued: "Queued", running: "Checking", "quota-wait": "Waiting for provider quota",
  "provider-failed": "Provider failed", "provider-disabled": "Provider disabled",
  "missing-source": "No linked publisher source", "not-tracked": "No longer tracked",
  "result-unavailable": "Result unavailable", refreshed: "Publisher checked", expired: "Receipt expired",
  readback: "Reading refreshed catalog data", pending: "Pending",
  skipped: "Automatic check stopped",
};
const retryable = computed(() => check.value?.jobs.some((job) => job.state === "expired" ||
  job.receipt?.rows.some((row) => row.sources.some((source) => source.terminal &&
    ["provider-failed", "result-unavailable"].includes(source.state)))));

function schedule() {
  if (!active || db.updatePending || !check.value || check.value.paused || (!check.value.automatic && !props.visible)) return;
  const pending = check.value.pending;
  const due = pending ? check.value.nextAttempt : check.value.nextCheck;
  const delay = Math.min(300000, Math.max(pending ? 3000 : 60000, (due || 0) * 1000 - Date.now()));
  if (!pending && !check.value.automatic) return;
  timer = window.setTimeout(() => {
    if (!active || generation !== db.accountGeneration) return;
    if (db.busy || db.syncing || db.linking || db.startupPending) return schedule();
    if (pending) void run("advance");
    else if (check.value!.nextCheck <= Date.now() / 1000) void run("scheduled");
    else schedule();
  }, delay);
}
watch(() => [props.visible, db.updatePending], () => {
  window.clearTimeout(timer);
  if (!busy.value) schedule();
});

async function run(mode: string) {
  if (busy.value || db.updatePending) return;
  window.clearTimeout(timer);
  busy.value = true;
  error.value = "";
  try {
    check.value = await action<Check>("desktop_game_refresh", { mode });
    if (active && generation === db.accountGeneration && ["start", "retry", "resume", "advance", "scheduled"].includes(mode)) {
      await db.refreshCommitted();
    }
  } catch (failure) {
    if (!active || db.updatePending || generation !== db.accountGeneration) return;
    error.value = String(failure);
    check.value = await action<Check>("desktop_game_refresh", { mode: "view" }).catch(() => check.value);
  } finally {
    busy.value = false;
    schedule();
  }
}
onMounted(() => run("view"));
onUnmounted(() => { active = false; window.clearTimeout(timer); });
</script>

<template>
  <section class="panel" aria-label="Publisher release check">
    <label v-if="check"><input type="checkbox" :checked="check.automatic" :disabled="busy"
      @change="run(check.automatic ? 'disable' : 'enable')" /> Check followed games daily while Desktop is open</label>
    <small>Automatic checks pause when a newer version is waiting. Skip that release or catch up to resume. Manual checks include all tracked games.</small>
    <p v-if="check?.paused">Automatic retries paused after three failures. Resume when the Website is available.</p>
    <small v-if="check?.pending && check.nextAttempt">Next attempt after {{ new Date(check.nextAttempt * 1000).toLocaleString() }}</small>
    <small v-if="check?.automatic && !check.pending && check.nextCheck">
      Next check after {{ new Date(check.nextCheck * 1000).toLocaleString() }}
    </small>
    <button v-if="!check?.pending" :disabled="busy" @click="run('start')">Check updates</button>
    <button v-else :disabled="busy" @click="run('resume')">Resume check</button>
    <button v-if="retryable && !check?.pending" :disabled="busy" @click="run('retry')">Retry failed checks</button>
    <p v-if="busy" role="status">Checking publisher releases…</p>
    <p v-if="error" role="alert">{{ error }}</p>
    <details v-if="check?.jobs.length">
      <summary>{{ check.pending ? 'Release check pending' : 'Release check results' }}</summary>
      <div v-for="job in check.jobs" :key="job.gameIds.join(',')">
        <p v-if="job.state !== 'complete'">{{ labels[job.state] }} · {{ job.gameIds.length }} games</p>
        <div v-for="row in job.receipt?.rows" :key="row.gameId">
          <p v-if="!row.sources.length">{{ check.titles[row.gameId] || 'Formerly tracked game' }} · {{ labels[row.state] }}</p>
          <p v-for="source in row.sources" :key="source.provider + source.state">
            {{ check.titles[row.gameId] || 'Formerly tracked game' }} · {{ source.provider }} · {{ source.state === 'refreshed' && job.state !== 'complete' ? labels.readback : labels[source.state] }}
            <template v-if="source.lastGood?.currentVersion"> · {{ source.lastGood.currentVersion }}</template>
            <template v-if="source.retryAt && source.state !== 'refreshed'"> · Retry after {{ new Date(source.retryAt).toLocaleTimeString() }}</template>
          </p>
        </div>
      </div>
    </details>
  </section>
</template>
