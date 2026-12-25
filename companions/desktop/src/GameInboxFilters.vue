<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { action, useLibrary } from "./library";
import { gameSearch, grades, type GameSearch } from "./gameFilters";

const filters = defineModel<GameSearch>({ required: true });
const db = useLibrary();
type SavedView = { name: string; filters: GameSearch };
const saved = ref<SavedView[]>([]);
const name = ref("");
const replacement = computed(() => saved.value.some(view => view.name.toLowerCase() === name.value.trim().toLowerCase()));
const count = computed(() => {
  const defaults = gameSearch();
  return (Object.keys(defaults) as (keyof GameSearch)[]).filter(key =>
    !["query", "sort", "pageSize", "decision"].includes(key) && filters.value[key] !== defaults[key]).length;
});

async function load(fields: Record<string,unknown> = {}) {
  const generation = db.accountGeneration;
  const data = await action<SavedView[]>("game_views",fields);
  if (generation === db.accountGeneration) saved.value = data;
}
onMounted(() => load().catch(error => (db.message = String(error))));
function apply(view?: SavedView) {
  filters.value = { ...gameSearch(), ...view?.filters };
  name.value = view?.name || "";
}
function save(remove = false) {
  db.run(async () => {
    await load({name:name.value.trim(),filters:remove ? null : filters.value,remove});
    if (remove) name.value = "";
    return remove ? "Saved view removed." : "Filter combination saved on this PC.";
  });
}
</script>

<template>
  <div class="toolbar">
    <input type="search" aria-label="Search Browser discoveries" v-model="filters.query"
      placeholder="Search title, description, creator, tag, ID or URL" />
    <select v-model="filters.decision" aria-label="Discovery decision">
      <option value="all">All discoveries</option>
      <option value="interested">Interested</option>
      <option value="ignored">Ignored or dismissed</option>
      <option value="installed">Installed</option>
      <option value="uninstalled">Uninstalled</option>
      <option value="unstarted">Unstarted</option>
      <option value="unrated">Unrated</option>
      <option v-for="(rating, grade) in grades" :key="grade" :value="grade">Grade {{ grade }} · {{ rating }}/10</option>
      <option value="update">Update available</option>
      <option value="unresolved">Unresolved</option>
      <option value="pending">Pending review</option>
      <option value="linked">Linked</option>
      <option value="dismissed">Dismissed</option>
    </select>
    <select v-model="filters.sort" aria-label="Sort games">
      <option value="title">Title A–Z</option>
      <option value="saved">Recently captured</option>
      <option value="recent">Recently played</option>
      <option value="oldest">Least recently played</option>
      <option value="rating">Highest rating</option>
    </select>
    <button type="button" @click="apply()">Reset filters</button>
  </div>
  <div v-if="saved.length" class="toolbar saved">
    <small>Saved on this PC</small>
    <button v-for="view in saved" :key="view.name" @click="apply(view)">{{ view.name }}</button>
  </div>
  <details>
    <summary>Combine filters <span v-if="count">· {{ count }} active</span></summary>
    <div class="settings-form">
      <label>Include all tags<input v-model="filters.include" placeholder="strategy, adventure" /></label>
      <label>Exclude any tags<input v-model="filters.exclude" placeholder="horror, sports" /></label>
      <label>Installation<select v-model="filters.installed">
        <option value="any">Any installation</option><option value="yes">Installed</option>
        <option value="no">Uninstalled</option><option value="unknown">Unknown</option>
      </select></label>
      <label>Play history<select v-model="filters.play">
        <option value="any">Any play history</option><option value="played">Played</option>
        <option value="unstarted">Unstarted</option>
      </select></label>
      <label>Rating<select v-model="filters.rating">
        <option value="any">Any rating</option>
        <option v-for="(rating, grade) in grades" :key="grade" :value="grade">Grade {{ grade }} · {{ rating }}</option>
        <option value="unrated">Unrated</option>
      </select></label>
      <label>Minimum rating<input type="number" min="0" max="10" step="0.1" v-model="filters.min" /></label>
      <label>Maximum rating<input type="number" min="0" max="10" step="0.1" v-model="filters.max" /></label>
      <label>Last played from<input type="date" v-model="filters.after" /></label>
      <label>Last played through<input type="date" v-model="filters.before" /></label>
      <label>Release<select v-model="filters.update">
        <option value="any">Any update state</option><option value="yes">Has update</option>
        <option value="no">No update</option><option value="unknown">Update unknown</option>
        <option value="suspect">Check captured version</option>
      </select></label>
    </div>
    <div class="toolbar">
      <label><input v-model="filters.planned" type="checkbox" /> Plan to play</label>
      <label><input v-model="filters.missing" type="checkbox" /> Missing metadata</label>
    </div>
    <p v-if="filters.min !== '' && filters.max !== '' && Number(filters.min) > Number(filters.max)">Minimum rating exceeds maximum.</p>
    <div class="toolbar saved">
      <input aria-label="Filter name" v-model="name" maxlength="60" placeholder="Name this view" />
      <button :disabled="db.busy || !name.trim()" @click="save()">{{ replacement ? "Update saved view" : "Save filters" }}</button>
      <button v-if="replacement" :disabled="db.busy" @click="save(true)">Remove saved view</button>
    </div>
  </details>
</template>

<style scoped>
.saved, .settings-form { margin-top: 10px; }
.settings-form :is(input,select) { min-width: 0; }
summary span { color: var(--accent); }
</style>
