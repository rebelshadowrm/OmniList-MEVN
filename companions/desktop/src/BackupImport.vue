<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { open } from "@tauri-apps/plugin-dialog";
import { action, useLibrary } from "./library";

interface Summary {
  sourceOwner?: string;
  sourceOrigin?: string;
  games: number;
  ratings: number;
  installations: number;
  sessions: number;
  review?: string;
  imported?: boolean;
}

const db = useLibrary();
const path = ref("");
const receipt = ref<Summary>();
const sourceOwned = ref(false);
const confirmation = ref("");
const issue = ref("");
const ready = computed(() => !!receipt.value?.review && sourceOwned.value &&
  !!db.accountId && confirmation.value === db.accountId);
function clear() {
  sourceOwned.value = false;
  confirmation.value = "";
  receipt.value = undefined;
  issue.value = "";
}
watch([path,() => db.accountGeneration], clear);
async function choose() {
  const generation = db.accountGeneration;
  try {
    const result = await open({multiple:false,filters:[{name:"Desktop backup",extensions:["sqlite3"]}]});
    if (generation === db.accountGeneration && typeof result === "string") path.value = result;
  } catch(error) { issue.value = String(error); }
}
function submit(apply = false) {
  if (apply && !ready.value) return;
  const selected = path.value;
  const generation = db.accountGeneration;
  db.run(async () => {
    const request = {path:selected, review:apply ? receipt.value?.review : null,
      confirm_owner:apply ? confirmation.value : null, source_owned:apply && sourceOwned.value};
    clear();
    try {
      const result = await action<Summary>("desktop_backup_import",request);
      if (path.value !== selected || generation !== db.accountGeneration) return "";
      receipt.value = result;
      if (result.imported) return "Local history copied. No storage folders were registered.";
    } catch(error) { issue.value = String(error); }
    return "";
  });
}
</script>

<template>
  <details v-if="db.target?.mode === 'personal'" class="storage-consent">
    <summary>Import local history from a Desktop backup</summary>
    <p v-if="receipt?.imported">
      Imported {{ receipt.games }} games and {{ receipt.ratings }} local ratings.
      Copies remain unavailable until you explicitly add their original storage folders.
      Review source IDs again before linking them.
    </p>
    <p v-else-if="db.roots.length || db.entries.length">This profile already has local installations or storage. Use a fresh PC profile for a backup import.</p>
    <template v-else>
      <p>Close the old app. Make a private backup, then choose your own backup’s <strong>library.sqlite3</strong>
        outside both app data folders. Keep any SQLite sidecars together. An active database needs a fresh closed backup.</p>
      <p>This one-time import keeps local titles, ratings, organization, progress and completed play sessions.
        It retains source IDs as suggestions. Save files, snapshots, sign-ins, account data, cleanup receipts and folder permissions stay behind.</p>
      <div class="toolbar">
        <input type="text" aria-label="Closed Desktop backup" v-model.trim="path" placeholder="Path to your backup of library.sqlite3"
          spellcheck="false" autocomplete="off" :disabled="db.busy" />
        <button :disabled="db.busy" @click="choose">Choose backup</button>
        <button :disabled="db.busy || db.syncing || !path" @click="submit()">Preview local history</button>
      </div>
      <p v-if="issue" role="alert">{{ issue }}</p>
      <section v-if="receipt?.review" class="panel">
        <h3>Review local history</h3>
        <p v-if="receipt.sourceOwner">Backup owner {{ receipt.sourceOwner }} · {{ receipt.sourceOrigin }}</p>
        <p v-else>Older local library. The backup has no recorded account owner.</p>
        <p>{{ receipt.games }} games · {{ receipt.installations }} installation records ·
          {{ receipt.ratings }} ratings · {{ receipt.sessions }} completed sessions</p>
        <p>Destination · {{ db.account }} · This PC · {{ db.accountId }}</p>
        <label><input type="checkbox" v-model="sourceOwned" /> I own this backup and want its local history in this account.</label>
        <div class="toolbar">
          <label>Type the destination account ID
            <input v-model.trim="confirmation" autocomplete="off" spellcheck="false" /></label>
          <button :disabled="db.busy || db.syncing || !ready" @click="submit(true)">Import reviewed local history</button>
          <button :disabled="db.busy" @click="clear">Cancel</button>
        </div>
      </section>
    </template>
  </details>
</template>
