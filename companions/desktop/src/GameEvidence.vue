<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { save } from "@tauri-apps/plugin-dialog";
import { action, useLibrary } from "./library";
import type { GameFacts } from "./gameFilters";

const props = defineProps<{ items: GameFacts[] }>();
const db = useLibrary();
type Review = {
  digest: string;
  records: {source:{externalId:string}; desktop:{copies:{version?:string}[]}}[];
};
const choices = computed(() => props.items.filter(item =>
  item.row.localCopies && !item.row.identityConflict && item.row.provider === "F95"));
const selected = ref<string[]>([]);
const review = ref<Review>();
watch(selected, () => review.value = undefined);
watch(choices, items => {
  const allowed = new Set(items.map(item => item.row.externalId));
  if (selected.value.some(id => !allowed.has(id))) selected.value = [];
});

function preview() {
  db.run(async () => {
    review.value = await action<Review>("game_evidence",{selection:selected.value});
    return "";
  });
}
function write() {
  db.run(async () => {
    const generation = db.accountGeneration;
    const digest = review.value?.digest;
    if (!digest) return "";
    const path = await save({
      defaultPath:"omnilist-installations.json",
      filters:[{name:"Private installation evidence",extensions:["json"]}],
    });
    if (!path || generation !== db.accountGeneration) return "";
    const result = await action<{exported:number}>("game_evidence",{selection:selected.value,digest,path});
    selected.value = [];
    return result.exported + " private installation records saved for import.";
  });
}
</script>

<template>
  <details>
    <summary>Share selected installations with Browser or Website · {{ choices.length }} eligible</summary>
    <p>Use this private file in the same library. It contains only F95 IDs, known versions and available copies.
      It cannot close tabs, rate games or prove a save works.</p>
    <p v-if="!choices.length">Choose an installed game with a confirmed F95 thread. Review conflicting IDs first.</p>
    <div v-else>
      <div class="toolbar">
        <button :disabled="db.busy || choices.length > 3000" @click="selected = choices.map(i => i.row.externalId)">Select filtered installations</button>
        <button :disabled="db.busy || !selected.length" @click="selected = []">Clear selection</button>
      </div>
      <div class="choices">
        <label v-for="item of choices" :key="item.row.externalId">
          <input type="checkbox" v-model="selected" :value="item.row.externalId" :disabled="db.busy" />
          {{ item.title }} · F95 {{ item.row.externalId }} · {{ item.row.localCopies }} {{ item.row.localCopies === 1 ? "copy" : "copies" }}
        </label>
      </div>
      <button :disabled="db.busy || !selected.length || selected.length > 3000" @click="preview">
        Preview {{ selected.length }} selected
      </button>
      <div v-if="review">
        <h3>Contents of the private JSON file</h3>
        <div class="choices">
          <div v-for="record in review.records" :key="record.source.externalId">
            F95 {{ record.source.externalId }} · Installed · {{ record.desktop.copies.map(copy => copy.version || 'Unknown version').join(', ') }}
          </div>
        </div>
        <button class="primary" :disabled="db.busy" @click="write">Save private file</button>
      </div>
    </div>
  </details>
</template>

<style scoped>
.choices { display: grid; gap: 5px; margin: 10px 0; max-height: 240px; overflow: auto; }
</style>
