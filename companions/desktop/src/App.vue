<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { action, useLibrary, type LinkStatus, type Media } from "./library";
import DeviceSignIn from "./DeviceSignIn.vue";
import AppUpdates from "./AppUpdates.vue";
import StorageSetup from "./StorageSetup.vue";
import LibraryBrowser from "./LibraryBrowser.vue";
import Workspace from "./Workspace.vue";
import MediaPage from "./MediaPage.vue";
import Cleanup from "./Cleanup.vue";
import Reconciliation from "./Reconciliation.vue";
import "./style.css";
const db = useLibrary();
const page = ref("Library"),
  gameId = ref(""),
  theme = ref(localStorage.getItem("theme") || "dark");
const starting = ref(true), restoreFailed = ref(false);
const updatesDialog = ref<HTMLDialogElement>();
const updatesOpen = ref(false);
let unlistenUpdates: UnlistenFn | undefined;
const selection = ref<Media[]>([]),
  scan = ref<{ running: boolean; visited?: number; detected?: number }>({
    running: false,
  });
const navigation = [
  ["Library", "▦"],
  ["Updates", "↻"],
  ["Storage", "▤"],
  ["Activity", "◷"],
  ["Review", "◇"],
  ["Reconcile", "?"],
  ["Cleanup", "?"],
  ["Settings", "⚙"],
];
const game = computed(() => db.media.find((m) => m.id === gameId.value));
const reviewCount = computed(
  () => db.media.filter((m) => m.review.length).length,
);
function go(view: string) {
  page.value = view;
  gameId.value = "";
}
function open(id: string) {
  gameId.value = id;
}
function bulk(games: Media[]) {
  selection.value = games;
  go("Storage");
}
watch(
  theme,
  (value) => {
    document.documentElement.dataset.theme = value;
    localStorage.setItem("theme", value);
  },
  { immediate: true },
);
watch(() => db.accountGeneration, async (generation) => {
  gameId.value = "";
  selection.value = [];
  scan.value = { running: false };
  if (!generation) {
    go("Library");
    return;
  }
  go("Library");
  await db.refresh().catch(() => {});
  await db.syncAccount(false);
  if (db.accountGeneration === generation && db.roots.length) void db.syncAccount(true);
});
async function poll() {
  const generation = db.accountGeneration;
  if (!generation) return;
  try {
    const status = await action<typeof scan.value>("scan_status");
    if (generation !== db.accountGeneration) return;
    scan.value = status;
    if (
      !db.busy &&
      db.entries.some((e) => e.sessions.some((s) => s.state === "observing"))
    )
      await db.refresh();
  } catch {
    /* next refresh */
  }
}
function startScan(path?: string) {
  db.run(async () => {
    const result = await action<{
      detected: number;
      cancelled: boolean;
      warnings: string[];
    }>(path ? "scan_root" : "scan", path ? { path } : {});
    await poll();
    if (db.account && !db.syncing) void db.syncAccount(false, true);
    return (
      (result.cancelled ? "Scan cancelled. " : "Scan complete. ") +
      result.detected +
      " installations seen." +
      (result.warnings.length
        ? " " + result.warnings.length + " locations need attention."
        : "")
    );
  });
}
let timer: number | undefined;
let accountTimer: number | undefined;
onMounted(async () => {
  void listen("show-desktop-updates", () => {
    if (!updatesDialog.value?.open) {
      updatesOpen.value = true;
      updatesDialog.value?.showModal();
    }
  }).then((unlisten) => { unlistenUpdates = unlisten; }).catch(() => {});
  try {
    db.setAccount(await action<LinkStatus>("device_restore"));
  } catch {
    restoreFailed.value = true;
  } finally {
    starting.value = false;
  }
  if (!db.account) void db.refresh().catch(() => {});
  timer = window.setInterval(poll, 1000);
  accountTimer = window.setInterval(() => {
    if (!db.busy && !scan.value.running) void db.syncAccount(false);
  }, 60_000);
});
onUnmounted(() => { window.clearInterval(timer); window.clearInterval(accountTimer); unlistenUpdates?.(); });
</script>
<template>
  <dialog ref="updatesDialog" class="desktop-updates-dialog" aria-label="Desktop app updates" @close="updatesOpen = false">
    <AppUpdates v-if="updatesOpen" />
    <button @click="updatesDialog?.close()">Close</button>
  </dialog>
  <main v-if="starting || !db.account" class="welcome">
    <p v-if="starting" role="status">Opening OmniList Desktop…</p>
    <DeviceSignIn v-else :restore-failed="restoreFailed" />
  </main>
  <div v-else class="shell">
    <aside class="rail">
      <div class="brand">
        <span class="brand-symbol">O</span>
        <div><strong>OmniList</strong><small>DESKTOP</small></div>
      </div>
      <nav aria-label="Primary navigation">
        <button
          v-for="[name, icon] in navigation"
          :key="name"
          :aria-label="name"
          :aria-current="name === page ? 'page' : undefined"
          @click="go(name)"
        >
          <span class="nav-icon" aria-hidden="true">{{ icon }}</span
          >{{ name
          }}<small v-if="name === 'Review' && reviewCount">{{
            reviewCount
          }}</small>
        </button>
      </nav>
      <div class="rail-foot"><span class="presence"></span>{{ db.account }}</div>
    </aside>
    <main>
      <MediaPage
        v-if="game"
        :key="game.id"
        :game="game"
        :origin="db.accountOrigin"
        @back="gameId = ''"
        @select="open"
      />
      <template v-else-if="page === 'Library' || page === 'Review'">
        <div v-if="db.account" class="toolbar">
          <button :disabled="db.syncing || db.busy" @click="db.syncAccount(false, true)">Refresh account library</button>
        </div>
        <StorageSetup v-if="page === 'Library' && !db.roots.length" :key="db.accountGeneration" />
        <LibraryBrowser
          :review="page === 'Review'"
          @select="(m) => open(m.id)"
        >
          <template #bulk="{ selected }"
            ><button :disabled="!selected.length" @click="bulk(selected)">
              Move selected…
            </button></template
          >
        </LibraryBrowser>
      </template>
      <Cleanup v-else-if="page === 'Cleanup'" />
      <Reconciliation v-else-if="page === 'Reconcile'" @select="open" />
      <Workspace
        v-else
        :view="page"
        :theme="theme"
        :selection="selection"
        :scan="scan"
        @theme="(v) => (theme = v)"
        @select="open"
        @scan="startScan"
      />
    </main>
  </div>
  <div
    class="status"
    role="status"
    v-if="db.account && (db.busy || db.syncing || db.message || scan.running)"
  >
    <span v-if="scan.running"
      >Scanning · {{ scan.visited?.toLocaleString() }} entries visited ·
      {{ scan.detected }} installations found</span
    >
    <span v-else>{{ db.syncing ? "Refreshing OmniList…" : db.busy ? "Working…" : db.message }}</span>
    <button v-if="scan.running" @click="action('cancel_scan')">
      Cancel scan
    </button>
    <button
      v-else-if="!db.busy"
      class="quiet"
      aria-label="Dismiss status"
      @click="db.message = ''"
    >
      ×
    </button>
  </div>
</template>
