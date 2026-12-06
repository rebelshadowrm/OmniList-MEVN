<script setup lang="ts">
import { ref, watch } from "vue";
import { open } from "@tauri-apps/plugin-dialog";
import { action, useLibrary } from "./library";

defineProps<{ settings?: boolean }>();
const db = useLibrary();
const legacyRoots = ref(0);
const enroll = ref(false);
const privateTitles = ref(false);

async function checkSetup() {
  const generation = db.accountGeneration;
  try {
    const state = await action<{ legacyRoots: number }>("desktop_setup");
    if (generation === db.accountGeneration) legacyRoots.value = state.legacyRoots;
  } catch {
    if (generation === db.accountGeneration) db.message = "Could not check for an earlier Desktop library.";
  }
}

watch(() => db.accountGeneration, () => {
  legacyRoots.value = 0;
  if (db.accountGeneration) void checkSetup();
}, { immediate: true });

function configure(legacy: boolean) {
  db.run(async () => {
    const generation = db.accountGeneration;
    const path = legacy ? null : await open({ directory: true });
    if ((!legacy && !path) || generation !== db.accountGeneration) return "";
    await db.addStorage(path, legacy, enroll.value, enroll.value && privateTitles.value);
    if (legacy) await checkSetup();
    return legacy ? "Existing folders and history copied. Scan from Settings when ready." : "Storage folder added.";
  });
}
</script>

<template>
  <section :class="{ panel: !settings }">
    <h2 v-if="!settings">Storage on this PC</h2>
    <p v-if="!db.roots.length">You can use your account library now or choose where Desktop should look for installed games.</p>
    <p v-if="legacyRoots">This PC has {{ legacyRoots }} {{ legacyRoots === 1 ? "folder" : "folders" }} from an earlier Desktop library. Adoption copies the saved records and history. You can scan from Settings when ready.</p>
    <div class="toolbar">
      <button class="primary" :disabled="db.busy || db.syncing" @click="configure(false)">{{ db.roots.length ? "Add storage folder" : "Set up storage" }}</button>
      <button v-if="legacyRoots" :disabled="db.busy || db.syncing" @click="configure(true)">Adopt existing folders</button>
    </div>
    <details class="storage-consent">
      <summary>Options for adding games to your account</summary>
      <p>Folder paths and saves stay on this PC.</p>
      <div><label><input v-model="enroll" type="checkbox" /> Add exact catalog matches to my OmniList library</label></div>
      <div v-if="enroll"><label><input v-model="privateTitles" type="checkbox" /> Also add unmatched games as private titles</label></div>
    </details>
  </section>
</template>
