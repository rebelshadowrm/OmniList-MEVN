<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import F95Discovery from "./F95Discovery.vue";
import type { Thread } from "./f95Review";
import F95Account from "./F95Account.vue";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { action, useLibrary, type LibraryAction, type LinkStatus, type Media } from "./library";
import DeviceSignIn from "./DeviceSignIn.vue";
import AppUpdates from "./AppUpdates.vue";
import StorageSetup from "./StorageSetup.vue";
import LibraryBrowser from "./LibraryBrowser.vue";
import GameLinks from "./GameLinks.vue";
import SafeMatches from "./SafeMatches.vue";
import GameReleaseCheck from "./GameReleaseCheck.vue";
import Workspace from "./Workspace.vue";
import MediaPage from "./MediaPage.vue";
import LibraryTools from "./Reconciliation.vue";
import "./style.css";
const db = useLibrary();
const page = ref("Library"),
  gameId = ref(""),
  gameAction = ref<LibraryAction>(),
  gameInstallation = ref<string>(),
  theme = ref(localStorage.getItem("theme") || "dark");
const starting = ref(true), restoreFailed = ref(false);
const updatesDialog = ref<HTMLDialogElement>();
const updatesOpen = ref(false);
let unlistenUpdates: UnlistenFn | undefined;
const listeners: UnlistenFn[] = [];
const selection = ref<Media[]>([]),
  scan = ref<{ running: boolean; phase?: "known" | "discovery"; visited?: number; detected?: number; total?: number; folder?: number; folders?: number }>({
    running: false,
  });
const navigation = [
  ["Library", "▦"],
  ["Updates", "↻"],
  ["Storage", "▤"],
  ["Activity", "◷"],
  ["Settings", "⚙"],
];
const game = computed(() => db.media.find((m) => m.id === gameId.value));
const libraryMode = ref(localStorage.getItem("library-view") || "table");
const browsing = computed(() => page.value === "Library");
const matchScope = ref<string[]>([]);
const matchInstallation = ref("");
const matchCandidate = ref<Thread>();
const libraryTool = ref<"" | "account" | "f95" | "groups">("");
const sidebar = computed(() => browsing.value && !libraryTool.value && libraryMode.value === "sidebar");
let navigationId = 0;
function canLeaveDetail() {
  if (!gameId.value || !document.querySelector('[data-unsaved-edit="true"]')) return true;
  db.message = "Save your changes or reset the edited fields before leaving this game.";
  return false;
}
function closeDetail() {
  navigationId++;
  db.openMedia = gameId.value = "";
}
function openTool(tool: typeof libraryTool.value, event?: MouseEvent, scope: readonly Media[] = [], copy = "", candidate?: Thread) {
  if (!canLeaveDetail()) return;
  matchInstallation.value = tool === "f95" ? copy : "";
  matchCandidate.value = tool === "f95" ? candidate : undefined;
  matchScope.value = tool === "account"
    ? scope.flatMap(item => item.localMediaIds?.length ? item.localMediaIds : [item.id])
    : scope.map(item => item.id);
  (event?.currentTarget as HTMLElement | undefined)?.closest("details")?.removeAttribute("open");
  closeDetail();
  if (tool && !browsing.value) {
    page.value = "Library";
    db.needsAllDetails = false;
    selection.value = [];
    returnView = undefined;
  }
  libraryTool.value = tool;
  if (content.value) content.value.scrollTop = 0;
}
const content = ref<HTMLElement>();
const detailsPane = ref<HTMLElement>();
let returnView: { focus: HTMLElement | null; scroll: number; inner: { node: HTMLElement; top: number; left: number }[] } | undefined;
async function go(view: string) {
  if (db.updatePending || !canLeaveDetail()) return;
  if (libraryTool.value && db.busy && db.account) return;
  const ticket = ++navigationId;
  const full = view === "Activity" || view === "Storage";
  if (full && !db.needsAllDetails) {
    try { await db.refresh(true); }
    catch (error) { if (ticket === navigationId) db.message = String(error); return; }
    if (ticket !== navigationId) return;
  }
  db.needsAllDetails = full;
  libraryTool.value = "";
  if (content.value) content.value.scrollTop = 0;
  returnView = undefined;
  selection.value = [];
  page.value = view;
  closeDetail();
}
async function open(id: string, intent?: LibraryAction, installation?: string, control?: HTMLElement) {
  if (!canLeaveDetail()) return;
  // A review can point to a constituent of a grouped account page.
  const entry = db.media.find(item => item.id === id)
    ?? db.media.find(item => item.localMediaIds?.includes(id));
  if (!entry) return;
  id = entry.id;
  const ticket = ++navigationId;
  try {
    if (!await db.detail(id) || ticket !== navigationId) return;
  } catch (error) {
    if (ticket === navigationId) { db.openMedia = gameId.value; db.message = String(error); }
    return;
  }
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
  if (!canLeaveDetail()) return;
  const view = returnView;
  returnView = undefined;
  closeDetail();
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
watch(libraryMode, (mode, prior) => {
  if (mode !== "sidebar" && browsing.value && !canLeaveDetail()) {
    libraryMode.value = prior;
    return;
  }
  localStorage.setItem("library-view", mode);
  if (browsing.value && mode !== "sidebar") {
    closeDetail();
    returnView = undefined;
  }
});
async function bulk(games: Media[]) {
  const generation = db.accountGeneration;
  await go("Storage");
  if (generation === db.accountGeneration && page.value === "Storage") selection.value = games;
}
watch(
  theme,
  (value) => {
    document.documentElement.dataset.theme = value;
    localStorage.setItem("theme", value);
  },
  { immediate: true },
);
type StorageEvent = { generation: string; root: string; state: string; changedMedia: string[] };
const warnings: Record<string, string> = {
  offline: "Drive offline. Showing the last known installations.",
  wrong_volume: "Different drive or root folder. Reconnect the original drive.",
  unverified: "Could not confirm this folder’s identity. Check the drive and scan this folder.",
  denied: "Access denied. Check folder permissions.",
  partial: "Some locations could not be checked. Last known entries were kept.",
  missing: "An installation is missing. Its history is still here.",
  unwatched: "Live notifications are unavailable. Checking this folder periodically.",
};
let remaining = new Set<string>();
let changes = new Set<string>();
let refreshTimer: number | undefined;
let maintenanceTimer: number | undefined;
let pendingRoots: ((ready: boolean) => void) | undefined;
let needsCatchup = false;
function initialRootsFinished() {
  db.indexing = remaining.size > 0;
  if (db.indexing) return;
  pendingRoots?.(true);
  if (needsCatchup && !db.pauseRequested) {
    needsCatchup = false;
    db.nextLinkCheck = Math.max(Date.now() + 1000, db.f95RetryAt * 1000);
    db.rescanOnRetry = false;
  }
}
function indexUpdate(event: StorageEvent) {
  const { generation, root, state, changedMedia } = event;
  if (generation !== db.accountGeneration || !db.roots.includes(root)) return;
  if (state === "ready" && db.storageWarnings[root]) needsCatchup = true;
  const offline = (s: string) => ["offline", "denied", "wrong_volume", "unverified"].includes(s);
  const recheck = offline(state) || !!db.storageWarnings[root] ||
    db.directories.some(d => d.path === root && offline(d.state));
  // The watcher has an initial result. An unfinished extraction may stay
  // pending indefinitely and must not block other games or account work.
  remaining.delete(root);
  initialRootsFinished();
  if (warnings[state]) db.storageWarnings[root] = warnings[state];
  else delete db.storageWarnings[root];
  // Refresh only entries whose display availability changed. SQLite keeps
  // its positive installation observations until absence is confirmed.
  if (recheck && state !== "partial") {
    for (const copy of db.entries) {
      if (copy.root === root && (offline(state) ? copy.available : copy.storageUnavailable))
        changes.add(copy.media);
    }
  }
  for (const id of changedMedia) changes.add(id);
  if (!changes.size) return;
  window.clearTimeout(refreshTimer);
  refreshTimer = window.setTimeout(async () => {
    if (generation !== db.accountGeneration || db.updatePending) return;
    const ids = [...changes];
    changes.clear();
    try {
      await db.refresh(db.needsAllDetails, ids);
      if (generation !== db.accountGeneration || db.pauseRequested) return;
      db.rescanOnRetry = false;
      db.nextLinkCheck = Math.max(Date.now() + 1000, db.f95RetryAt * 1000);
    } catch (error) {
      if (generation === db.accountGeneration) db.message = String(error);
    }
  }, 250);
}
watch(() => !db.updatePending && db.backgroundReady && db.accountGeneration && JSON.stringify(db.directories.map(d => [d.path,d.role])),
  async (key, previous) => {
    if (!key) return;
    const generation = db.accountGeneration;
    // An explicit folder addition restarts the watcher after the initial sync.
    // Retry the plan once its new roots can contribute positive observations.
    if (previous && !db.startupPending) needsCatchup = true;
    remaining = new Set(db.directories.filter(d => d.role !== "backup").map(d => d.path));
    db.indexing = !!remaining.size;
    try {
      const result = await action<{roots:string[]}>("desktop_watch");
      if (generation !== db.accountGeneration) return;
      remaining = new Set(result.roots.filter(p => remaining.has(p)));
      initialRootsFinished();
    } catch {
      if (generation !== db.accountGeneration) return;
      for (const root of remaining) db.storageWarnings[root] = warnings.partial;
      remaining.clear();
      initialRootsFinished();
    }
  });
async function startAccount(generation: string) {
  if (db.updatePending || (db.cached && !await db.validateSession())) return;
  if (generation !== db.accountGeneration || db.updatePending) return;
  // Don't hold up account sync for a stalled mount. Only positively checked
  // installations participate in the automatic plan. Catch up when it returns.
  if (!db.backgroundReady || db.indexing) {
    const ready = await new Promise<boolean>(resolve => {
      const timer = window.setTimeout(() => done(false), 2500);
      const done = (ok: boolean) => {
        window.clearTimeout(timer);
        if (pendingRoots === done) pendingRoots = undefined;
        resolve(ok);
      };
      pendingRoots = done;
    });
    if (generation !== db.accountGeneration) return;
    needsCatchup = !ready;
  }
  await db.linkInstalled("saved", true, false, true);
}
watch(() => db.accountGeneration, async (generation) => {
  window.clearTimeout(refreshTimer);
  window.clearTimeout(maintenanceTimer);
  pendingRoots?.(false);
  needsCatchup = false;
  changes.clear();
  remaining.clear();
  closeDetail();
  libraryTool.value = "";
  matchScope.value = [];
  matchCandidate.value = undefined;
  selection.value = [];
  scan.value = { running: false };
  void go("Library");
  if (!generation) return;
  try {
    await db.refresh(false);
    if (generation !== db.accountGeneration) return;
    // Commit the list first. Validation and maintenance do not own the UI.
    await nextTick();
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    if (generation !== db.accountGeneration) return;
    // Give the newly visible library priority for its first interaction.
    maintenanceTimer = window.setTimeout(() => {
      if (generation === db.accountGeneration) db.backgroundReady = true;
    }, 350);
    await startAccount(generation);
  } catch (error) {
    if (generation === db.accountGeneration) db.message = String(error);
  } finally {
    if (generation === db.accountGeneration) db.startupPending = false;
  }
});
let polling = false;
async function poll() {
  const generation = db.accountGeneration;
  if (!generation || db.f95Setup || polling || !db.loaded || db.updatePending) return;
  polling = true;
  try {
    if (db.scanning || db.busy || scan.value.running) {
      const status = await action<typeof scan.value>("scan_status");
      if (generation !== db.accountGeneration) return;
      scan.value = status;
    }
    if (db.validationAt && !db.validating && Date.now() >= db.validationAt) void startAccount(generation);
    else if (!db.startupPending && !scan.value.running && !db.pairingF95 && db.resumePendingEdit()) return;
    else if (!db.validationAt && !db.startupPending && !db.validating && !scan.value.running && !db.busy && !db.syncing && !db.linking && !db.pairingF95 &&
        db.nextLinkCheck > 0 && Date.now() >= db.nextLinkCheck) {
      // The first eligible game can arrive after the initial account sync.
      void db.linkInstalled(db.rescanOnRetry, true, true, db.shouldOfferF95Setup());
    }
    else if (!db.validationAt && !db.startupPending && !db.validating && !scan.value.running && !db.busy && !db.syncing && !db.linking && !db.pairingF95 &&
        db.nextInventorySync > 0 && Date.now() >= db.nextInventorySync) void db.syncAccount(false);
    // Expire local snoozes even when the library stays open overnight.
    const now = Date.now() / 1000;
    for (const game of db.media) {
      if (game.releaseReminder?.resumeAt != null && game.releaseReminder.resumeAt <= now)
        delete game.releaseReminder;
    }
    if (!db.busy) {
      const observed = db.entries.filter(e => e.observing || e.sessions?.some(s => s.state === "observing"));
      if (observed.length) await db.refresh(db.needsAllDetails, observed.map(e => e.media));
    }
  } catch {
    /* next refresh */
  } finally { polling = false; }
}
function startScan(path?: string) {
  const generation = db.accountGeneration;
  db.run(async () => {
    const result = await action<{
      detected: number;
      cancelled: boolean;
      warnings: string[];
    }>(path ? "scan_root" : "scan", path ? { path } : {});
    await poll();
    if (generation === db.accountGeneration && db.account && !result.cancelled) void db.linkInstalled(false);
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
  void listen<{phase:string}>("desktop-update-progress", ({ payload }) => {
    const paused = payload.phase !== "resumed";
    db.updatePreparation(paused);
    if (paused) {
      pendingRoots?.(false);
      window.clearTimeout(refreshTimer);
    } else if (db.accountGeneration) {
      // If installation was cancelled, pick up the last committed edits.
      void db.refreshCommitted().catch(() => {});
    }
  }).then(stop => listeners.push(stop)).catch(() => {});
  void listen("show-desktop-updates", () => {
    if (!db.updatePending && !updatesDialog.value?.open) {
      updatesOpen.value = true;
      updatesDialog.value?.showModal();
    }
  }).then((unlisten) => { unlistenUpdates = unlisten; }).catch(() => {});
  try {
    const [, status, stopIndex, stopSession] = await Promise.all([
      db.checkWebsite(false), action<LinkStatus>("device_resume"),
      listen<StorageEvent>("storage-index", ({payload}) => indexUpdate(payload)),
      listen<string>("desktop-session-ended", ({payload}) => {
        if (payload && payload === db.accountGeneration) db.setAccount({state:"disconnected"});
      }),
    ]);
    listeners.push(stopIndex, stopSession);
    db.setAccount(status);
  } catch {
    restoreFailed.value = true;
  } finally {
    starting.value = false;
  }
  // Confirm a clean signed-out startup against the isolated guest database.
  if (!db.account && !restoreFailed.value) void action("library_summary").catch(() => {});
  timer = window.setInterval(poll, 1000);
});
onUnmounted(() => {
  window.clearInterval(timer);
  window.clearTimeout(maintenanceTimer);
  pendingRoots?.(false);
  window.clearTimeout(refreshTimer);
  for (const stop of listeners) stop();
  unlistenUpdates?.();
});
</script>
<template>
  <dialog ref="updatesDialog" class="desktop-updates-dialog" aria-label="Desktop app updates"
    @close="!updatesDialog?.open && (updatesOpen = false)"
    @cancel="db.updatePending && $event.preventDefault()">
    <AppUpdates v-if="updatesOpen" />
    <button :disabled="db.updatePending" @click="updatesDialog?.close()">Close</button>
  </dialog>
  <main v-if="starting || !db.account" class="welcome">
    <p v-if="starting" role="status">Opening OmniList Desktop…</p>
    <DeviceSignIn v-else :restore-failed="restoreFailed" />
  </main>
  <main v-else-if="db.f95Setup" class="welcome">
    <section class="panel f95-setup" aria-labelledby="setup-title">
      <small>Signed in to OmniList as {{ db.account }}</small>
      <h1 id="setup-title">Find your games with F95</h1>
      <p>Desktop checks My List and the OmniList catalog first. Sign in to search F95 by title for games it still can’t identify.</p>
      <p>Desktop checks for OmniList Browser first. If it’s unavailable, sign in here. Your OmniList account remembers your F95 member number. Your F95 session stays in the browser you use.</p>
      <F95Account setup />
      <button v-if="!db.pairingF95" class="quiet" @click="db.skipF95()">Continue without F95</button>
      <small>Set this up later in Settings → Account &amp; app.</small>
    </section>
  </main>
  <div v-else class="shell" :inert="db.updatePending">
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
          :disabled="!!libraryTool && db.busy"
          :aria-current="name === page ? 'page' : undefined"
          @click="go(name)"
        >
          <span class="nav-icon" aria-hidden="true">{{ icon }}</span>{{ name }}
        </button>
      </nav>
      <div class="rail-foot">
        <strong>{{ db.libraryLabel }} · {{ db.account }}</strong>
        <small>{{ db.accountOrigin }}</small>
        <small role="status">{{ db.syncLabel }}</small>
        <button v-if="Object.keys(db.storageWarnings).length" class="quiet" @click="go('Storage')">
          Storage · {{ Object.keys(db.storageWarnings).length }} need attention
        </button>
        <small v-if="db.linkSummary" role="status">{{ db.searchingF95 ? "Checking F95 matches…" : db.linkSummary }}</small>
        <button v-if="db.linkHint && !browsing" class="quiet" @click="go('Library')">Check linking in Library</button>
      </div>
    </aside>
    <main ref="content" :class="{ 'library-workspace': sidebar || browsing && !game && !libraryTool, 'library-split': sidebar }">
      <div v-if="game || sidebar" ref="detailsPane" class="library-details">
        <MediaPage
          v-if="game"
          :key="[game.id, gameAction, gameInstallation].join(':')"
          :game="game"
          :origin="db.accountOrigin"
          :intent="gameAction"
          :installation="gameInstallation"
          :in-sidebar="sidebar"
          @review="(m, copy, candidate) => openTool('f95', undefined, [m], copy, candidate)"
          @back="back"
          @select="open"
        />
        <p v-else class="library-details-placeholder">Select a game to open its details.</p>
      </div>
      <GameReleaseCheck v-if="db.account && db.backgroundReady" :key="db.accountGeneration"
        v-show="page === 'Updates' && !game" :visible="page === 'Updates' && !game" />
      <template v-if="browsing">
        <LibraryBrowser
          :key="db.accountGeneration"
          v-show="!libraryTool && (sidebar || !game)"
          v-model:mode="libraryMode"
          :opened-title="sidebar ? game?.id : undefined"
          @select="(m, intent, installation) => open(m.id, intent, installation)"
          @match="(m) => openTool('f95', undefined, [m])"
        >
          <template #account="{ results }">
            <button :disabled="db.syncing || db.busy" aria-label="Refresh account library" @click="db.syncAccount(false)">Refresh<span class="refresh-qualifier"> account library</span></button>
            <details class="filter library-tools">
              <summary>Library tools</summary>
              <div class="popout">
                <button :disabled="db.busy || db.syncing || db.linking || db.pairingF95"
                  @click="($event.currentTarget as HTMLElement).closest('details')?.removeAttribute('open'); db.linkInstalled()">Scan installed games</button>
                <SafeMatches :key="db.accountGeneration" />
                <button :disabled="db.busy || db.syncing || !results.length"
                  @click="openTool('account', $event, results)">Review matches in results ({{ results.length }})</button>
                <button @click="openTool('groups', $event)">Group duplicate copies</button>
              </div>
            </details>
          </template>
          <template v-if="db.loaded && page === 'Library' && !db.roots.length" #setup>
            <StorageSetup :key="db.accountGeneration" />
          </template>
          <template #bulk="{ selected }"
            ><button :disabled="!selected.length" @click="bulk(selected)">
              Move selected…
            </button></template
          >
        </LibraryBrowser>
        <div v-if="libraryTool" v-show="!game" class="page">
          <button :disabled="db.busy" @click="openTool('')">← Back to Library</button>
          <GameLinks v-if="libraryTool === 'account'" :scope="matchScope" :key="db.accountGeneration" @select="open" />
          <F95Discovery v-else-if="libraryTool === 'f95'" :media="matchScope[0]" :installation="matchInstallation" :candidate="matchCandidate" :key="db.accountGeneration"
            @select="(media, installation) => open(media, 'installations', installation)" />
          <LibraryTools v-else section="groups" @select="open" />
        </div>
      </template>
      <Workspace
        v-else
        :key="page + db.accountGeneration"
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
    v-if="db.account && (db.busy || db.message || scan.running)"
  >
    <span v-if="scan.running && scan.phase === 'known'">Checking saved locations · {{ scan.visited?.toLocaleString() }} of {{ scan.total?.toLocaleString() }} checked · {{ scan.detected }} changed</span>
    <span v-else-if="scan.running && scan.phase === 'discovery'">Looking for new or moved games · {{ scan.detected }} installations found</span>
    <span v-else-if="scan.running"
      >Full scan · {{ scan.visited?.toLocaleString() }} entries visited ·
      {{ scan.detected }} installations found</span
    >
    <span v-else>{{ db.message || "Working…" }}</span>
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
