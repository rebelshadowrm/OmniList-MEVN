<script setup lang="ts">
import { ref, watch } from "vue";
import { open } from "@tauri-apps/plugin-dialog";
import { action, useLibrary } from "./library";
import BackupImport from "./BackupImport.vue";

defineProps<{ settings?: boolean }>();
const db = useLibrary();
const legacyRoots = ref(0);
const enroll = ref(false);
const privateTitles = ref(false);
const typedPath = ref("");
const localDirectory = /^[a-z]:[\\/][^<>:"|?*]+$/i;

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

function configure(legacy: boolean, typed = false) {
  db.run(async () => {
    const generation = db.accountGeneration;
    const path = legacy ? null : typed ? typedPath.value.trim() : await open({ directory: true });
    if (typed && (!path || !localDirectory.test(path))) return "Enter the full path of a local game folder.";
    if ((!legacy && !path) || generation !== db.accountGeneration) return "";
    await db.addStorage(path, legacy, enroll.value, enroll.value && privateTitles.value);
    typedPath.value = "";
    if (legacy) await checkSetup();
    return legacy ? "Existing folders and history copied. Checking installed games." : "Storage folder added.";
  });
}
</script>

<template>
  <section :class="{ panel: !settings }">
    <h2 v-if="!settings">Storage on this PC</h2>
    <p v-if="!db.roots.length">You can use your account library now or choose where Desktop should look for installed games.</p>
    <p v-if="legacyRoots">This PC has {{ legacyRoots }} {{ legacyRoots === 1 ? "folder" : "folders" }} from an earlier Desktop library. Adoption copies the saved records and history and checks installed games.</p>
    <p>Desktop checks your folders at sign-in. Every installed game gets an OmniList page. Unfinished pages are public and marked Details needed. Installation paths and save files stay on this PC.</p>
    <div class="toolbar">
      <button class="primary" :disabled="db.busy || db.syncing" @click="configure(false)">{{ db.roots.length ? "Add storage folder" : "Set up storage" }}</button>
      <button v-if="legacyRoots" :disabled="db.busy || db.syncing" @click="configure(true)">Adopt existing folders</button>
    </div>
    <details>
      <summary>Enter a folder path</summary>
      <p>Use an existing folder for this account. Desktop will scan it for games. Keep backups and downloads in separate folders.</p>
      <div class="toolbar">
        <input aria-label="Local game folder" v-model.trim="typedPath" placeholder="C:\Games"
          autocomplete="off" spellcheck="false" />
        <button :disabled="db.busy || db.syncing || !localDirectory.test(typedPath)" @click="configure(false,true)">Add and scan this folder</button>
      </div>
    </details>
    <BackupImport v-if="settings" />
    <details class="storage-consent">
      <summary>Options for adding games to your account</summary>
      <p>Folder paths and saves stay on this PC.</p>
      <div><label><input v-model="enroll" type="checkbox" /> Also check additional catalog providers for exact IDs</label></div>
      <div v-if="enroll && db.target?.mode === 'rehearsal'"><label><input v-model="privateTitles" type="checkbox" /> Also add unmatched games as private titles</label></div>
    </details>
  </section>
</template>
