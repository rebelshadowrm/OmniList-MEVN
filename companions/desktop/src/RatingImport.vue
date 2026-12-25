<script setup lang="ts">
import { computed, ref } from "vue";
import { open } from "@tauri-apps/plugin-dialog";
import { action, displayPath, useLibrary } from "./library";

type Score = { review: string; media: string; title: string; path: string; rating: number };
type Preview = { scored: number; unmatched: number; blocked: number; rated: number; duplicate: number; rows: Score[] };
const db = useLibrary();
const file = ref("");
const preview = ref<Preview>();
const selected = ref<string[]>([]);
const query = ref("");
const confirm = ref(false);
const reading = ref(false);
const saving = ref(false);
const stop = ref(false);
const message = ref("");
const locked = computed(() => reading.value || db.busy || db.linking || db.syncing || db.pairingF95);
const visible = computed(() => {
  const term = query.value.trim().toLowerCase();
  return (preview.value?.rows || []).filter(r => confirm.value
    ? selected.value.includes(r.review)
    : !term || r.title.toLowerCase().includes(term) || r.path.toLowerCase().includes(term));
});
async function choose() {
  if (locked.value) return;
  reading.value = true;
  const generation = db.accountGeneration;
  try {
    const path = await open({ filters: [{ name: "LocalGen game export", extensions: ["json"] }] });
    if (!path || generation !== db.accountGeneration) return;
    selected.value = [];
    query.value = "";
    preview.value = undefined;
    confirm.value = false;
    message.value = "";
    file.value = path;
    const result = await action<Preview>("desktop_rating_import", { path });
    if (db.accountGeneration === generation) preview.value = result;
  } catch (error) { message.value = String(error); }
  finally { reading.value = false; }
}
async function apply() {
  if (locked.value || !confirm.value || !selected.value.length) return;
  const picks = selected.value.slice();
  const generation = db.accountGeneration;
  stop.value = false;
  saving.value = true;
  let saved = 0;
  try {
    await db.run(async () => {
      try {
        for (let i = 0; i < picks.length && !stop.value; i += 25) {
          if (db.accountGeneration !== generation) return "";
          message.value = "Saving ratings · " + saved + " of " + picks.length + " verified";
          const batch = picks.slice(i, i + 25);
          const result = await action<{ saved: number; error?: string }>("desktop_rating_import",
            { path: file.value, selected: batch });
          saved += result.saved;
          if (result.error || result.saved !== batch.length) throw Error(result.error || "Check pending account edits.");
        }
        message.value = saved + " of " + picks.length + " ratings saved to My List.";
      } catch (error) {
        message.value = saved + " ratings verified. Import stopped. " + String(error) +
          " Check pending account edits and preview again before continuing.";
      }
      selected.value = [];
      preview.value = undefined;
      confirm.value = false;
      return message.value;
    });
  } finally { saving.value = false; }
}
</script>

<template>
  <section class="panel">
    <h2>Import ratings</h2>
    <p>After scanning your game folders, choose a LocalGen export. A saved score of 85 becomes 8.5 on My List.
      Only exact installation paths with an unrated account entry qualify. Existing ratings, progress and files stay unchanged.</p>
    <button :disabled="locked" @click="choose">{{ reading ? "Reading scores…" : "Choose LocalGen JSON" }}</button>
    <small v-if="file"> {{ displayPath(file) }}</small>
    <p v-if="message" role="status">{{ message }}</p>
    <button v-if="saving" :disabled="stop" @click="stop = true">Stop after this batch</button>
    <template v-if="preview && !saving">
      <p role="status">{{ preview.rows.length }} eligible of {{ preview.scored }} scored games ·
        {{ preview.unmatched }} without a unique installation · {{ preview.rated }} already rated ·
        {{ preview.duplicate }} duplicate scores · {{ preview.blocked }} awaiting a link, sync or pending edit</p>
      <template v-if="preview.rows.length">
        <div class="toolbar" v-if="!confirm">
          <input v-model="query" type="search" aria-label="Filter scores" placeholder="Search games or paths" />
          <button :disabled="!visible.length" @click="selected = [...new Set([...selected, ...visible.map(r => r.review)])]">Select shown ({{ visible.length }})</button>
          <button :disabled="!selected.length" @click="selected = []">Clear selection</button>
          <button :disabled="locked || !selected.length" @click="confirm = true">Review {{ selected.length }} selected</button>
        </div>
        <div v-else class="toolbar">
          <strong>Save these {{ selected.length }} ratings to My List?</strong>
          <button class="primary" :disabled="locked" @click="apply">Save ratings</button>
          <button @click="confirm = false">Back to selection</button>
        </div>
        <div class="scores">
          <table>
            <thead><tr><th>Game</th><th>Rating</th><th>Installation</th></tr></thead>
            <tbody><tr v-for="row in visible" :key="row.review">
              <td><label><input v-if="!confirm" type="checkbox" v-model="selected" :value="row.review" /> {{ row.title }}</label></td>
              <td>{{ row.rating }}/10</td><td class="path">{{ displayPath(row.path) }}</td>
            </tr></tbody>
          </table>
          <p v-if="!visible.length">No scores match this search.</p>
        </div>
      </template>
    </template>
  </section>
</template>

<style scoped>
.scores { overflow: auto; max-height: 50vh; }
.scores td:first-child { min-width: 12em; white-space: normal; }
.scores .path { white-space: normal; overflow-wrap: anywhere; }
</style>
