<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import { action, useLibrary } from "./library";

type Source = { provider: string; state: string; terminal: boolean; retryAt?: string; lastGood?: { currentVersion: string | null } };
type Row = { gameId: string; state: string; sources: Source[] };
type Check = { pending: boolean; titles: Record<string, string>; jobs: { state: string; gameIds: string[]; receipt?: { rows: Row[] } }[] };

const db = useLibrary();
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
};
const retryable = computed(() => check.value?.jobs.some((job) => job.state === "expired" ||
  job.receipt?.rows.some((row) => row.sources.some((source) => source.terminal &&
    ["provider-failed", "result-unavailable"].includes(source.state)))));

async function run(mode: string) {
  if (busy.value) return;
  window.clearTimeout(timer);
  busy.value = true;
  error.value = "";
  try {
    check.value = await action<Check>("desktop_game_refresh", { mode });
    if (mode !== "view") await db.refresh();
    if (active && check.value.pending) timer = window.setTimeout(() => run("advance"), 3000);
  } catch (failure) {
    error.value = String(failure);
    check.value = await action<Check>("desktop_game_refresh", { mode: "view" }).catch(() => check.value);
  } finally {
    busy.value = false;
  }
}
onMounted(() => run("view"));
onUnmounted(() => { active = false; window.clearTimeout(timer); });
</script>

<template>
  <section class="panel" aria-label="Publisher release check">
    <button v-if="!check?.pending" :disabled="busy" @click="run('start')">Check updates</button>
    <button v-else :disabled="busy" @click="run('advance')">Resume check</button>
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
