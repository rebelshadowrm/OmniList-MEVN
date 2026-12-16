<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { action, useLibrary, type LibraryAction, type LinkStatus, type Media } from "./library";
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
  showAccount = ref(false),
  gameId = ref(""),
  gameAction = ref<LibraryAction>(),
  gameInstallation = ref<string>(),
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
const libraryMode = ref(localStorage.getItem("library-view") || "table");
const browsing = computed(() => page.value === "Library" || page.value === "Review");
const sidebar = computed(() => browsing.value && libraryMode.value === "sidebar");
const content = ref<HTMLElement>();
const detailsPane = ref<HTMLElement>();
let returnView: { focus: HTMLElement | null; scroll: number; inner: { node: HTMLElement; top: number; left: number }[] } | undefined;
const reviewCount = computed(
  () => db.media.filter((m) => m.review.length).length,
);
function go(view: string) {
  returnView = undefined;
  selection.value = [];
  page.value = view;
  showAccount.value = false;
  gameId.value = "";
}
function openAccountLibrary() {
  go("Library");
  showAccount.value = true;
  void db.syncAccount(false);
}
function open(id: string, intent?: LibraryAction, installation?: string, control?: HTMLElement) {
  if (!db.media.some((item) => item.id === id)) return;
  if ((!gameId.value || sidebar.value) && content.value) {
    const focus = control ?? document.activeElement;
    returnView = {
      focus: focus instanceof HTMLElement && content.value.contains(focus) ? focus : null,
      scroll: content.value.scrollTop,
      inner: Array.from(content.value.querySelectorAll<HTMLElement>(".virtual-list, .audit-scroll"))
        .map((node) => ({ node, top: node.scrollTop, left: node.scrollLeft })),
    };
  }
  gameAction.value = intent;
  gameInstallation.value = installation;
  gameId.value = id;
  void nextTick(() => {
    const pane = sidebar.value ? detailsPane.value : content.value;
    if (pane) pane.scrollTop = 0;
  });
}
async function back() {
  const view = returnView;
  returnView = undefined;
  gameId.value = "";
  await nextTick();
  if (!view || !content.value || gameId.value) return;
  const focus = view.focus?.isConnected ? view.focus : content.value.querySelector<HTMLElement>(".page-heading h1");
  if (focus && focus !== view.focus) focus.tabIndex = -1;
  focus?.focus({ preventScroll: true });
  if (sidebar.value) return;
  content.value.scrollTop = view.scroll;
  for (const { node, top, left } of view.inner) {
    if (node.isConnected) {
      node.scrollTop = top;
      node.scrollLeft = left;
    }
  }
}
watch(libraryMode, (mode) => {
  localStorage.setItem("library-view", mode);
  if (browsing.value && mode !== "sidebar") {
    gameId.value = "";
    returnView = undefined;
  }
});
function bulk(games: Media[]) {
  go("Storage");
  selection.value = games;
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
});
onUnmounted(() => { window.clearInterval(timer); unlistenUpdates?.(); });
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
    <main ref="content" :class="{ 'library-workspace': sidebar || page === 'Library' && !game, 'library-split': sidebar }">
      <div v-if="game || sidebar" ref="detailsPane" class="library-details">
        <MediaPage
          v-if="game"
          :key="[game.id, gameAction, gameInstallation].join(':')"
          :game="game"
          :origin="db.accountOrigin"
          :intent="gameAction"
          :installation="gameInstallation"
          :in-sidebar="sidebar"
          @back="back"
          @select="open"
        />
        <p v-else class="library-details-placeholder">Select a game to open its details.</p>
      </div>
      <template v-if="browsing">
        <LibraryBrowser
          :key="db.accountGeneration"
          v-show="sidebar || !game"
          v-model:mode="libraryMode"
          :review="page === 'Review'"
          :account-only="showAccount"
          :opened-title="sidebar ? game?.id : undefined"
          @select="(m, intent) => open(m.id, intent)"
        >
          <template #account>
            <button :disabled="db.syncing || db.busy" @click="db.syncAccount(false, true)">Refresh account library</button>
          </template>
          <template v-if="page === 'Library' && !db.roots.length" #setup>
            <StorageSetup :key="db.accountGeneration" />
          </template>
          <template #bulk="{ selected }"
            ><button :disabled="!selected.length" @click="bulk(selected)">
              Move selected…
            </button></template
          >
        </LibraryBrowser>
      </template>
      <Cleanup v-else-if="page === 'Cleanup'" v-show="!game" />
      <Reconciliation v-else-if="page === 'Reconcile'" :key="db.accountGeneration" v-show="!game" :active="!game"
        @select="open" @account="openAccountLibrary" />
      <Workspace
        v-else
        v-show="!game"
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
