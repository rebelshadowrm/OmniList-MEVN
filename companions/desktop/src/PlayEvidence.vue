<script setup lang="ts">
import { ref } from "vue";
import { action } from "./library";

type Row = {
  media: string; title: string; installed: boolean; saveEvidence: string;
  slots: number; incomplete: boolean; suggestedStatus: string | null; existingStatus: string | null; accountTracked: boolean;
};
const emit = defineEmits<{ select: [string] }>();
const result = ref<{ rows: Row[]; next: number | null }>();
const suggest = ref(false);
const offset = ref(0);
const busy = ref(false);
const error = ref("");
const statuses: Record<string,string> = {
  playing:"Playing", in_progress:"Playing", planning:"Plan to Play", unstarted:"Unstarted",
  completed:"Completed", caught_up:"Caught up", dropped:"Dropped", "on-hold":"On hold", on_hold:"On hold", repeating:"Repeating",
};
const labels: Record<string,string> = {
  slots:"Recognized Ren’Py slot filenames", persistent_only:"Persistent data only",
  unverified_files:"Files found; save format unverified", config_only:"Configuration or logs only",
  none_found:"No slots found in checked locations", unknown:"Save location unknown or unavailable",
};
async function load(start = 0) {
  busy.value = true;
  error.value = "";
  try {
    result.value = await action("play_preview", { offset:start, suggest:suggest.value });
    offset.value = start;
  } catch (cause) { error.value = String(cause); }
  finally { busy.value = false; }
}
</script>

<template>
  <section class="panel">
    <h2>Play evidence</h2>
    <p>Inspect filenames in known save folders and folders you selected. Installed state and account status are shown separately.</p>
    <label><input type="checkbox" v-model="suggest" :disabled="busy" @change="result && load(offset)" /> Preview status suggestions</label>
    <div class="actions"><button :disabled="busy" @click="load()">Check known save folders</button></div>
    <p v-if="error" role="alert">{{ error }}</p>
    <table v-if="result?.rows.length">
      <thead><tr><th scope="col">Game</th><th scope="col">Installation</th><th scope="col">Save evidence</th><th scope="col">Status</th></tr></thead>
      <tbody><tr v-for="row in result.rows" :key="row.media">
        <td><button class="quiet" @click="emit('select', row.media)">{{ row.title }}</button></td>
        <td>{{ row.installed ? "Installed here" : "Not installed here" }}</td>
        <td>{{ labels[row.saveEvidence] }}<small v-if="row.slots">{{ row.slots }} found</small><small v-if="row.incomplete">Some locations are unresolved</small></td>
        <td>{{ row.existingStatus ? statuses[row.existingStatus] || row.existingStatus : row.suggestedStatus ? `Preview: ${statuses[row.suggestedStatus]}` : row.accountTracked ? "Account status kept" : "No status recorded" }}</td>
      </tr></tbody>
    </table>
    <p v-else-if="result">No local games or linked discoveries to check.</p>
    <div v-if="result && (offset || result.next !== null)" class="actions">
      <button :disabled="busy || !offset" @click="load(Math.max(0, offset - 50))">Previous games</button>
      <button :disabled="busy || result.next === null" @click="result.next !== null && load(result.next)">Next games</button>
    </div>
  </section>
</template>
