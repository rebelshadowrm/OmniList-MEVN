<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import {
  action,
  displayPath,
  lastPart,
  published,
  tagsFor,
  threadFor,
  titleSearchKey,
  values,
  useLibrary,
  type Entry,
  type LibraryAction,
  type Media,
} from "./library";
import HistoryReview from "./HistoryReview.vue";
import ReleaseReminder from "./ReleaseReminder.vue";
import ReleaseDownload from "./ReleaseDownload.vue";
import Cover from "./Cover.vue";
import GameDetails from "./GameDetails.vue";
import MatchReview from "./MatchReview.vue";
import type { Thread } from "./f95Review";
import CatalogResolver from "./CatalogResolver.vue";
import ManageInstallation from "./ManageInstallation.vue";
import Cleanup from "./Cleanup.vue";
import WorkEvidence from "./WorkEvidence.vue";
import PlayParts from "./PlayParts.vue";
import { displayName, installationsFor, libraryFamilies, physicalCount, playableChoices } from "./workFamilies";
import { progressChanges, savedSelection } from "./gameEdits";
const attribution = ref("");
const props = defineProps<{ game: Media; origin: string; intent?: LibraryAction; installation?: string; inSidebar?: boolean }>();
const emit = defineEmits<{ back: []; select: [string,LibraryAction?,string?]; review: [Media, string?, Thread?] }>();
const db = useLibrary();
const editor = ref<HTMLElement>();

function f95CopyStatus(reason?: string) {
  return reason === "confirmed_thread" ? "Confirmed for this copy" :
    reason === "bundled_thread" ? "ID from game files" : "Suggested match";
}
async function openF95Work(id: string) {
  try { await invoke("f95_open_thread", { id }); }
  catch (error) { db.message = String(error); }
}
async function openAccountPage() {
  const game = props.game;
  const privatePage = !!game.accountPrivatePage;
  const id = privatePage ? game.accountTracking : game.accountEntity;
  if (!id) return;
  try { await invoke("open_catalog_game", { id, privatePage }); }
  catch (error) { db.message = String(error); }
}
const tab = ref(props.intent === "version" || props.intent === "installations" ? "Installations" : props.intent === "saves" ? "Saves" : "Overview"),
  chosen = ref(props.installation || ""),
  grouping = ref(false),
  match = ref(""),
  groupTarget = ref("");
const family = computed(() => libraryFamilies(db.media, db.entries).get(props.game.id));
const games = computed(() => family.value && (family.value.grouped || family.value.thread)
  ? family.value.games : [props.game]);
const index = computed(() => new Map(db.entries.map(e => [e.id, e])));
const all = computed(() => installationsFor(props.game, index.value));
const familyEntries = computed(() => games.value.flatMap(game => installationsFor(game, index.value)));
const plan = computed(() => playableChoices(games.value, familyEntries.value));
const stackSource = computed(() => family.value?.confirmedThread
  ? games.value.find(game => game.accountThreads?.includes(family.value!.thread!))
  : undefined);
const waiting = computed(() => !!db.openMedia && db.openMedia !== props.game.id);
const workThread = computed(() => threadFor(props.game, new Set(all.value
  .filter(copy => copy.available && !copy.embeddedIn && copy.f95Work && ["confirmed_thread","bundled_thread"].includes(copy.f95Reason || ""))
  .map(copy => copy.f95Work!.id))));

// Explain local recommendations without pooling play history or treating
// a shared tag, collection or credit as an identity match.
const related = computed(() => {
  const creators = new Map<string, Set<string>>();
  const threadTags = new Map<string, Set<string>>();
  const threads = new Map<string, Set<string>>();
  const normalize = (s: string) => s.trim().toLowerCase();
  const normalizeCredit = (s: string) => normalize(s).replace(/\s+(?:games|studio|productions)$/, "");
  for (const copy of db.entries) {
    if (copy.embeddedIn || !copy.available) continue;
    if (copy.f95Work) {
      const tags = threadTags.get(copy.media) ?? new Set<string>();
      const ids = threads.get(copy.media) ?? new Set<string>();
      ids.add(copy.f95Work.id);
      for (const tag of copy.f95Work.tags ?? []) if (normalize(tag)) tags.add(normalize(tag));
      threadTags.set(copy.media, tags);
      threads.set(copy.media, ids);
    }
    const credit = copy.f95Work?.creator || copy.details.fileIdentity?.creator;
    if (!credit?.trim()) continue;
    const names = creators.get(copy.media) ?? new Set<string>();
    names.add(normalizeCredit(credit));
    creators.set(copy.media, names);
  }
  const current = props.game;
  const names = creators.get(current.id);
  const tags = new Set(tagsFor(current).map(normalize).filter(Boolean));
  return db.media.flatMap(other => {
    if (other.id === current.id || [...(threads.get(other.id) ?? [])].some(id => threads.get(current.id)?.has(id))) return [];
    const overlap = [...(threadTags.get(other.id) ?? [])].filter(t => threadTags.get(current.id)?.has(t));
    const sameCreator = [...(creators.get(other.id) ?? [])].some(name => names?.has(name));
    const collection = current.details?.collection?.trim();
    const shared = [...new Set(tagsFor(other).map(normalize).filter(tag => tags.has(tag)))];
    const reasons = [];
    if (sameCreator) reasons.push("Same creator");
    if (collection && collection === other.details?.collection?.trim()) reasons.push(collection);
    if (shared.length >= 2) reasons.push(shared.slice(0, 3).join(", "));
    if (overlap.length >= 3) reasons.push(overlap.length + " shared F95 tags");
    return reasons.length ? [{ game: other, reasons, sameCreator, count: shared.length + overlap.length }] : [];
  }).sort((a, b) => Number(b.sameCreator) - Number(a.sameCreator) || b.count - a.count ||
    a.game.title.localeCompare(b.game.title)).slice(0, 8);
});
const history = computed(() =>
  db.entries.filter(
    (e) =>
      props.game.installations.includes(e.id) ||
      props.game.embedded.includes(e.id),
  ),
);
const active = computed(() =>
  all.value.find((e) => e.id === props.game.active),
);
const copies = computed(() => physicalCount(all.value));
const recommended = computed(() => {
  if (family.value && !family.value.grouped)
    return playableChoices([props.game], all.value).recommended?.entry;
  const choice = plan.value.recommended;
  return choice?.game.id === props.game.id ? choice.entry : undefined;
});
// An explicit choice stays attached to that installation ID. If the folder
// vanishes while this page is open, never silently launch a different copy.
const entry = computed(() => chosen.value
  ? history.value.find(e => e.id === chosen.value)
  : recommended.value || active.value || all.value[0]);
const updateSources = computed(() => {
  const selected = entry.value;
  const primary = plan.value.rows.find(row => row.preferred)?.entry ||
    (props.game.primaryChosen ? active.value : undefined);
  return selected && selected.id === primary?.id && selected.partView?.role !== "independent"
    ? familyEntries.value.filter(copy => copy.available && copy.id !== selected.id &&
        copy.partView?.role === "update")
    : [];
});
const needsPrimary = computed(() => (copies.value > 1 || (copies.value > 0 && !!props.game.primaryMissing)) && !props.game.primaryChosen);
// A retained opening preference is independent of the storage primary.
// Never turn an offline preference into permission to play the last other copy.
const preferredOffline = computed(() => (family.value?.grouped ? familyEntries.value : all.value)
  .some(copy => !copy.available && copy.partView?.preferred));
const needsChoice = computed(() => !chosen.value && !recommended.value &&
  (needsPrimary.value || (!!family.value?.grouped && plan.value.copies > 1) ||
    (preferredOffline.value && (family.value?.grouped ? plan.value.copies : copies.value) > 0)));
const launchCopy = computed(() => needsChoice.value ? undefined : entry.value);
const browserGame = (copy?: Entry) => copy?.details.engine === "Twine";
function play(copy?: Entry) {
  if (!copy?.available || copy.embeddedIn || !copy.launcher || db.busy) return;
  run("launch", { installation: copy.id }, browserGame(copy)
    ? "Opened the game with your default HTML app."
    : "Game launcher started.");
}
const canPlay = computed(() => Boolean(!waiting.value && launchCopy.value?.available && !launchCopy.value.embeddedIn && launchCopy.value.launcher));
const pickLauncher = computed(() => !waiting.value && launchCopy.value?.available
  && !launchCopy.value.embeddedIn && !launchCopy.value.launcher && !!launchCopy.value.details.launchers?.length);
async function chooseLauncher() {
  if (!pickLauncher.value) return;
  showTab("Installations");
  await nextTick();
  const input = editor.value?.querySelector<HTMLSelectElement>("[data-launcher-picker]");
  input?.scrollIntoView({ block:"center" });
  input?.focus({ preventScroll:true });
}
const cleanupId = ref("");
const cleanupCopy = computed(() => all.value.find(i => props.game.primaryChosen && i.available &&
  i.id === cleanupId.value && i.id !== props.game.active && copies.value > 1));
function choosePrimary(i: Entry) {
  if (!canSwitch(props.game.id)) return;
  db.run(async () => {
    await action("set_active", { installation:i.id });
    cleanupId.value = "";
    chosen.value = i.id;
    historyInstallation.value = i.id;
    replacement.value = undefined;
    return "Primary installation saved. All folders and saves are unchanged.";
  });
}
const newest = computed(() =>
  all.value.find((e) => e.id === props.game.newest),
);
const categoryField = ref<HTMLInputElement>();
const backButton = ref<HTMLButtonElement>();
onMounted(() => {
  if (props.intent === "category") categoryField.value?.focus();
  else if (!props.inSidebar && props.intent !== "version") backButton.value?.focus();
});
const primarySave = computed(() => entry.value?.manual.length ? null : entry.value?.details.primarySave);
const saveLocations = computed(() => {
  const locations = entry.value?.details.locations || [];
  return [...locations.filter((s) => s.path === primarySave.value),
          ...locations.filter((s) => s.path !== primarySave.value)];
});
const latest = computed(() => published(props.game));
const saved = computed(() => savedSelection(props.game));
const reviewedProgress = ref(saved.value.progress);
const reviewedRating = ref<string | number>(saved.value.rating);
const rating = ref<string | number>(reviewedRating.value);
const personalState = ref(reviewedProgress.value.status);
const playedRelease = ref(reviewedProgress.value.played);
const following = ref(reviewedProgress.value.following);
const editRevision = ref(props.game.accountRevision);
const editTracking = ref(props.game.accountTracking);
const editTracked = ref(!!props.game.accountTracked);
const savingEdit = ref(false);
const editError = ref("");
const editChanged = computed(() => editRevision.value !== props.game.accountRevision ||
  editTracking.value !== props.game.accountTracking || editTracked.value !== !!props.game.accountTracked);
const disableSave = computed(() => savingEdit.value || editChanged.value ||
  (props.game.accountTracked ? props.game.accountRevision == null || !db.account : db.busy));
const personalDirty = computed(() => String(rating.value) !== String(reviewedRating.value) ||
  personalState.value !== reviewedProgress.value.status ||
  playedRelease.value.trim() !== reviewedProgress.value.played ||
  following.value !== reviewedProgress.value.following);
const discardKey = ref("");
function reloadAccountValues() {
  reviewedProgress.value = saved.value.progress;
  personalState.value = reviewedProgress.value.status;
  playedRelease.value = reviewedProgress.value.played;
  following.value = reviewedProgress.value.following;
  rating.value = reviewedRating.value = saved.value.rating;
  editRevision.value = props.game.accountRevision;
  editTracking.value = props.game.accountTracking;
  editTracked.value = !!props.game.accountTracked;
  editError.value = "";
}
watch([saved, () => props.game.accountRevision, () => props.game.accountTracking], () => {
  // A sync or detail refresh must never reset an input the user is editing.
  if (!savingEdit.value && !personalDirty.value && !editError.value) reloadAccountValues();
});
async function saveAccountEdit(patch: Record<string, unknown>, accepted: () => void) {
  if (disableSave.value) return;
  const media = props.game.id;
  const generation = db.accountGeneration;
  savingEdit.value = true;
  editError.value = "";
  try {
    const queued = await action<{ key: string }>("desktop_tracking", {
      media, ...patch, reviewed_revision: editRevision.value, queue_only: true,
    });
    if (generation !== db.accountGeneration) return;
    accepted();
    db.message = "Saved on this device. Waiting for account sync.";
    // The durable receipt is sufficient to leave the page or restart.
    // Network retries must never hold the editor or the global busy flag.
    void db.refresh(false,[media]).catch(() => {
      if (generation === db.accountGeneration) db.message = "Saved on this device. Refresh to see the pending edit.";
    });
    void db.deliverQueued(media, queued.key);
  } catch (error) {
    if (generation === db.accountGeneration) editError.value = String(error);
  } finally {
    savingEdit.value = false;
  }
}
function handlePending(key: string, discard: boolean) {
  const media = props.game.id;
  db.run(async () => {
    if (!discard) db.message = "Checking the current account before retrying…";
    await action("desktop_pending_write", { media, key, discard });
    discardKey.value = "";
    return discard ? "Pending selection removed. Refresh the Website to check any earlier submission." :
      "Website readback verified the selected edit.";
  });
}
const historyStates: Record<string, string> = {
  unstarted: "Plan to play", planning: "Plan to play", playing: "In progress", in_progress: "In progress",
  caught_up: "Caught up", "caught-up": "Caught up", completed: "Completed", dropped: "Dropped", on_hold: "On hold", "on-hold": "On hold",
};
function historyValue(value: string | number | boolean | null) {
  if (value === null) return "No value";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return String(value);
}
function historyStatus(value: string | number | boolean | null) {
  return historyStates[String(value)] ?? historyValue(value);
}
const recoveryMode = ref("all");
const backupFolder = ref<{ destination: string; available: boolean }>();
watch(tab, async (value) => {
  if (value === "Saves") {
    try { backupFolder.value = await action("save_backup_root", { path: null }); }
    catch { backupFolder.value = undefined; }
  }
}, { immediate: true });
function saveProgress() {
  if (disableSave.value) return;
  const selected = { status: personalState.value, played: playedRelease.value.trim(), following: following.value };
  if (props.game.accountTracked) {
    const patch = progressChanges(reviewedProgress.value, selected);
    if (patch.played === "") {
      db.message = "Enter the played version to keep. This form cannot clear a recorded version.";
      return;
    }
    if (!Object.keys(patch).length) {
      db.message = "No account progress changes selected.";
      return;
    }
    void saveAccountEdit(patch, () => { reviewedProgress.value = selected; });
    return;
  }
  run(
    "progress",
    {
      media: props.game.id,
      state: personalState.value,
      played_version: playedRelease.value.trim() || null,
      followed: following.value,
    },
    "Progress saved.",
    () => { reviewedProgress.value = selected; },
  );
}
function copyHistorical() {
  run(
    "backup_historical",
    { media: props.game.id },
    "Historical saves verified and backed up.",
  );
}
function importBackup() {
  db.run(async () => {
    const path = await open({ directory: true });
    if (!path) return "";
    await action("import_snapshot", { media: props.game.id, path });
    return "Portable save snapshot verified and attached.";
  });
}
const aliases = ref(props.game.details?.aliases.join(", ") || ""),
  tags = ref(props.game.details?.tags.join(", ") || "");
const collection = ref(props.game.details?.collection || ""),
  category = ref(props.game.details?.category || "");
const organization = computed(() => JSON.stringify([aliases.value,tags.value,collection.value,category.value]));
const savedOrganization = ref(organization.value);
const dirty = computed(() => personalDirty.value || savingEdit.value || savedOrganization.value !== organization.value);
function resetOrganization() {
  [aliases.value,tags.value,collection.value,category.value] = JSON.parse(savedOrganization.value);
}
const online = ref<{
  id: string;
  title: { userPreferred: string };
  developer?: string;
  matchedAlias?: string;
}[]>([]),
  catalogQuery = ref(props.game.title);
const catalogMiss = ref("");
const packageCatalogTitle = computed(() =>
  !props.game.catalog && copies.value === 1 && entry.value?.available && !entry.value.embeddedIn
    ? entry.value.details.catalogTitleHint
    : undefined,
);
function searchPackageTitle(title: string) {
  catalogQuery.value = title;
  searchCatalog();
}
const preview = ref<{
    snapshotLocation: string;
    defaultRecoveryFolder: string;
    manifest: {
      locations: string[];
      files: { relative: string; location: number; bytes: number }[];
    };
  }>(),
  snapshot = ref("");
const historyInstallation = ref(props.installation || recommended.value?.id || "");
function historyLabel(i: Entry) {
  const label = plan.value.rows.find(row => row.entry.id === i.id)?.label;
  const folder = lastPart(i.path);
  return label ? (label.includes(folder) ? label : label + " · " + folder)
    : [i.partView?.label, i.version, folder].filter(Boolean).join(" · ");
}
function canSwitch(id: string) {
  if (waiting.value) return false;
  if ((id !== props.game.id && dirty.value) || editor.value?.querySelector('[data-unsaved-edit="true"]')) {
    db.message = "Save or discard your edits before switching copies.";
    return false;
  }
  return true;
}
function showTab(next: string) {
  if (editor.value?.querySelector('.detail-body [data-unsaved-edit="true"]')) {
    db.message = "Save or discard your edits before changing sections.";
    return;
  }
  tab.value = next;
}
function choosePart(id: string, installation: string) {
  if (!canSwitch(id)) return;
  if (id !== props.game.id) {
    if (games.value.some(game => game.id === id && game.installations.includes(installation)))
      emit("select", id, undefined, installation);
    return;
  }
  if (!history.value.some(item => item.id === installation)) return;
  chosen.value = historyInstallation.value = installation;
  cleanupId.value = "";
  replacement.value = preview.value = undefined;
}
function chooseSaveCopy(event: Event) {
  const input = event.target as HTMLSelectElement;
  choosePart(props.game.id, input.value);
  input.value = entry.value?.id || "";
}
function focusChoice() {
  const button = editor.value?.querySelector<HTMLButtonElement>(".variants button:enabled");
  if (button) button.focus();
  else showTab("Installations");
}
const shownHistory = computed(() => historyInstallation.value
  ? history.value.filter((item) => item.id === historyInstallation.value)
  : history.value);
const pastLaunches = computed(() =>
  shownHistory.value
    .flatMap((item) =>
      item.launches
        .filter(
          (time) => !item.sessions.some((session) => session.started === time),
        )
        .map((time) => ({ time, folder: historyLabel(item), browser: browserGame(item) })),
    )
    .sort((a, b) => b.time.localeCompare(a.time)),
);
const rows = computed(() =>
  shownHistory.value
    .flatMap((e) => e.sessions.map((s) => ({ ...s, folder: historyLabel(e) })))
    .sort((a, b) => b.started.localeCompare(a.started)),
);
const candidateList = computed(() => {
  const peers = new Map(
    entry.value?.candidates.map((c) => [c.media, c.confidence]),
  );
  return db.media
    .filter(
      (m) =>
        m.id !== props.game.id &&
        [m.title, ...m.aliases].some((t) => titleSearchKey(t).includes(titleSearchKey(match.value))),
    )
    .sort(
      (a, b) =>
        (peers.get(b.id) || 0) - (peers.get(a.id) || 0) ||
        a.title.localeCompare(b.title),
    )
    .slice(0, 50);
});
function run(op: string, fields: Record<string, unknown>, message: string, accepted?: () => void) {
  db.run(async () => {
    await action(op, fields);
    accepted?.();
    return message;
  });
}
function dismissCandidate() {
  if (!entry.value) return;
  run(
    "dismiss",
    { installation: entry.value.id, media: groupTarget.value },
    "Installations kept separate.",
  );
  grouping.value = false;
}
function group() {
  if (!entry.value) return;
  const installation = entry.value.id;
  const media = groupTarget.value;
  db.run(async () => {
    await action("link", { installation, media });
    grouping.value = false;
    emit("select", media);
    return "Installation grouped.";
  });
}
function unlink() {
  if (!entry.value) return;
  db.run(async () => {
    const installation = entry.value!.id;
    await action("unlink", { installation });
    await db.refresh();
    const moved = db.entries.find((e) => e.id === installation);
    if (moved) emit("select", moved.media);
    return "Previous grouping restored.";
  });
}
const replacement = ref<{
  id: string;
  from: string;
  to: string;
  currentSaves: string[];
  proposedSaves: string[];
  coverage: string;
  version: string | null;
}>();
function previewReplacement(id: string) {
  db.run(async () => {
    replacement.value = {
      ...(await action<Omit<NonNullable<typeof replacement.value>, "id">>(
        "local_replacement",
        { installation: id, preview: true },
      )),
      id,
    };
    return "";
  });
}
function activateReplacement() {
  db.run(async () => {
    if (!replacement.value) return "";
    const { id, ...expected } = replacement.value;
    await action("local_replacement", {
      installation: id,
      preview: false,
      expected,
    });
    chosen.value = "";
    replacement.value = undefined;
    return "Active version changed after save verification.";
  });
}
function chooseArtwork() {
  db.run(async () => {
    const path = await open({
      filters: [
        { name: "Artwork", extensions: ["jpg", "jpeg", "png", "webp"] },
      ],
    });
    if (!path) return "";
    await action("artwork", { media: props.game.id, path });
    return "Artwork cached locally.";
  });
}
function inspect(id: string) {
  db.run(async () => {
    preview.value = undefined;
    preview.value = await action("preview", { snapshot: id });
    snapshot.value = id;
    return "Snapshot verified.";
  });
}
function recover() {
  db.run(async () => {
    const result = await action<{ recovery: string }>("recover_files", {
      snapshot: snapshot.value,
      mode: recoveryMode.value,
      preview: false,
    });
    return "Recovery copy at " + displayPath(result.recovery);
  });
}
function recoverTo() {
  db.run(async () => {
    const target = await open({ directory: true });
    if (!target) return "";
    const result = await action<{ recovery: string }>("recover_files", {
      snapshot: snapshot.value,
      mode: recoveryMode.value,
      preview: false,
      target,
    });
    return "Recovery copy at " + displayPath(result.recovery);
  });
}
function organize() {
  const submitted = organization.value;
  run(
    "organize",
    {
      media: props.game.id,
      aliases: values(aliases.value),
      tags: values(tags.value),
      category: category.value,
      collection: collection.value,
      preserve_rating: true,
    },
    "Library details saved.",
    () => { savedOrganization.value = submitted; },
  );
}
function saveRating() {
  if (disableSave.value) return;
  const value = rating.value === "" ? null : Number(rating.value);
  if (props.game.accountTracked) {
    if (value !== null) {
      void saveAccountEdit({ rating: value }, () => { reviewedRating.value = value; });
    }
  } else {
    run("rate_local", { media: props.game.id, rating: value }, "Local rating saved.",
      () => { reviewedRating.value = value ?? ""; });
  }
}
function searchCatalog() {
  db.run(async () => {
    online.value = [];
    catalogMiss.value = "";
    const query = catalogQuery.value;
    const result = await action<{ results: typeof online.value; more?: boolean; variantQuery?: string }>(
      "catalog_search",
      { origin: props.origin, query, media: props.game.id },
    );
    online.value = result.results;
    if (result.more) return "More catalog candidates exist. Use a more specific title or alias.";
    if (!result.results.length) catalogMiss.value = query;
    if (result.variantQuery && online.value.length) return `Catalog candidates for ${result.variantQuery}.`;
    return online.value.length ? "" : "No public OmniList catalog matches.";
  });
}

</script>
<template>
  <section ref="editor" class="page media-page" :data-unsaved-edit="dirty || undefined">
    <button ref="backButton" class="quiet" :aria-label="inSidebar ? 'Close game details' : 'Back'" @click="emit('back')">
      {{ inSidebar ? "Close details" : "← Back" }}
    </button>
    <div class="hero">
      <Cover :game="game" @attribution="attribution = $event" />
      <div class="hero-text">
        <h1>{{ game.identity?.titleSource === 'user' ? displayName(game) : family?.confirmedThread ? family.title : displayName(game) }}</h1>
        <p v-if="game.identity?.titleSource === 'suggestion'">Suggested F95 title · Saved as {{ game.title }}</p>
        <p>
          <template v-if="game.engine">{{ game.engine }} ·</template>
          {{
            game.installed
              ? copies + (copies === 1 ? " installation" : " installations")
              : game.installState === "uninstalled"
                ? "Uninstalled"
                : "Installation unavailable"
          }}
        </p>
        <div class="hero-actions">
          <button v-if="needsChoice" class="primary" @click="focusChoice">Choose a copy to play</button>
          <button v-else-if="pickLauncher" class="primary" :disabled="db.busy" @click="chooseLauncher">Choose launcher</button>
          <button v-else
            class="primary play"
            :disabled="!canPlay || db.busy"
            @click="play(launchCopy)"
          >
            ▶ {{ browserGame(launchCopy) ? "Play in browser" : plan.copies > 1 ? "Play selected copy" : "Play" }}</button>
          <button @click="showTab('Installations')">Manage installations</button>
        </div>
        <p v-if="canPlay && browserGame(launchCopy)">
          Opens this local game with your default HTML app. Desktop records the launch.
          Your browser manages saves and Desktop cannot measure playtime.
        </p>
        <p v-if="chosen && !entry">The selected copy is no longer listed. Choose an available installation.</p>
        <p v-else-if="needsChoice && preferredOffline">Your preferred copy is offline. Select another copy to play.</p>
        <p v-else-if="entry && !entry.available">This installation is unavailable.</p>
        <p v-else-if="entry?.embeddedIn">This copy is kept for platform history.</p>
        <p v-else-if="!needsChoice && entry && !entry.launcher">
          {{ pickLauncher ? "Select which file Play should open for this copy." : "No launch target detected for this copy." }}
        </p>
        <div class="hero-stats">
          <span class="installation-summary">
            <template v-if="needsChoice">
              <small>Play selection</small>
              <strong>{{ plan.copies === 1 ? "1 installed copy" : "Choose from " + plan.copies + " installed" }}</strong>
            </template>
            <template v-else>
              <small>{{ launchCopy?.available ? (plan.copies > 1 ? "Selected version" : "Installed version") : "Last installed version" }}</small>
              <strong>{{ (launchCopy ? launchCopy.version : game.lastInstalledVersion) || "Unknown" }}</strong>
              <small v-if="launchCopy?.details.versionConfidence === 'probable' && launchCopy.version">Unconfirmed local hint</small>
              <small v-if="launchCopy" class="path">{{ displayPath(launchCopy.path) }}</small>
            </template>
          </span>
          <span class="release-summary">
            <small>Latest published release</small>
            <strong v-if="!latest.length">Unknown</strong>
            <span v-for="p in latest" :key="p.source">
              {{ p.source }} {{ p.version }}<small v-if="p.stale">Cached</small>
            </span>
          </span>
          <span><small>Last observed play</small>{{ game.lastPlayed?.slice(0, 10) || "No observation" }}</span>
          <span><small>Confirmed playtime</small>{{ game.seconds ? Math.max(1, Math.round(game.seconds / 60)) + " min" : "—" }}</span>
        </div>
      </div>
    </div>
    <PlayParts :game="game" :selected="entry" :family="family" :entries="familyEntries" :plan="plan"
      :waiting="waiting" :needs-choice="needsChoice" @choose="choosePart" />
    <nav class="tabs" aria-label="Game sections">
      <button
        v-for="t in ['Overview', 'Installations', 'Saves', 'History']"
        :key="t"
        :aria-current="tab === t ? 'page' : undefined"
        @click="showTab(t)"
      >
        {{ t }}<template v-if="t === 'Installations' && copies > 1"> ({{ copies }})</template>
      </button>
    </nav>
    <div class="detail-body">
      <section v-if="game.pendingEdits?.length" class="panel">
        <h2>Pending account edits</h2>
        <p>Each selection stays on this device until the Website verifies it. Cleanup will wait for a decision.</p>
        <div v-for="edit in game.pendingEdits" :key="edit.key" class="line">
          <div>
            <strong>{{ edit.state === 'conflict' ? 'Review changed tracking' : 'Awaiting verification' }} · Revision {{ edit.revision }}</strong>
            <small v-if="edit.patch.rating != null">Rating {{ edit.patch.rating }}/10</small>
            <small v-if="edit.patch.status">{{ historyStatus(edit.patch.status) }}</small>
            <small v-if="edit.patch.lastPlayedVersion">Played version {{ edit.patch.lastPlayedVersion.value }}</small>
            <small v-if="edit.patch.following != null">Following {{ edit.patch.following ? 'yes' : 'no' }}</small>
            <small v-if="edit.history">Includes a play event</small>
            <small v-if="edit.nextAt">Retry after {{ new Date(edit.nextAt * 1000).toLocaleString() }}</small>
          </div>
          <div class="toolbar">
            <button :disabled="db.busy || db.syncing" @click="handlePending(edit.key, false)">Check and resume</button>
            <button v-if="discardKey !== edit.key" :disabled="db.busy" @click="discardKey = edit.key">Forget selection…</button>
            <template v-else>
              <small>This clears the pending selection. Any saved Website change remains.</small>
              <button :disabled="db.busy" @click="handlePending(edit.key, true)">Forget on this device</button>
              <button @click="discardKey = ''">Cancel</button>
            </template>
          </div>
        </div>
      </section>
      <p v-if="editError" role="alert">Your selection is still here. {{ editError }} Try saving again.</p>
      <button v-if="!editChanged && !savingEdit && (personalDirty || editError)" class="quiet"
        @click="reloadAccountValues">Discard unsaved rating and progress</button>
      <button v-if="savedOrganization !== organization" class="quiet"
        @click="resetOrganization">Discard unsaved organization edits</button>
      <section v-if="editChanged" class="panel">
        <p>Account tracking changed. Loading the latest values will replace unsaved rating and progress.</p>
        <button :disabled="savingEdit" @click="reloadAccountValues">Load current values</button>
      </section>
      <template v-if="tab === 'Overview'">
        <MatchReview :game="game" :family="family" :entries="index" :disabled="waiting || savingEdit" @page="openAccountPage"
          @review="(copy, candidate) => emit('review',game,copy,candidate)" @select="id => emit('select',id)" />
        <WorkEvidence :game="game" :copy="entry" :attribution="attribution" />
        <GameDetails :key="game.id + db.accountGeneration" :game="game" :copy="entry" :thread="workThread" @review="emit('review',game,entry?.id)" />
        <ReleaseDownload v-if="workThread" :key="workThread" :thread="workThread" :game="game"
          :expected="game.updateEvidence?.publishedVersion" />
        <CatalogResolver :key="game.id + db.accountGeneration" :title="game.title" />
        <div class="detail-grid">
          <section class="panel">
            <h2>Installation summary</h2>
            <dl>
              <dt>
                {{
                  game.installed
                    ? "Selected installation"
                    : "Last installed version"
                }}
              </dt>
              <dd>
                {{
                  needsChoice ? "Choose a copy" :
                    (game.installed ? launchCopy?.version : game.lastInstalledVersion) || "Unknown"
                }}
              </dd>
              <dt>Newest local copy</dt>
              <dd>
                {{
                  newest?.version ||
                  (!game.installed
                    ? "No available copy"
                    : copies > 1
                      ? "Ordering uncertain"
                      : "Unknown")
                }}
              </dd>
            </dl>
            <details v-if="game.review.length">
              <summary>Review reasons</summary>
              <ul><li v-for="reason in game.review" :key="reason">{{ reason }}</li></ul>
            </details>
          </section>
          <section class="panel">
            <h2>Ratings &amp; sources</h2>
            <p v-if="game.accountTracked && game.localRating != null && game.localRating !== game.accountRating">
              Local rating {{ game.localRating }}/10. Review local history to copy it to your account.
            </p>
            <form class="settings-form" @submit.prevent="saveRating">
              <label>{{ game.accountTracked ? "OmniList account rating / 10" : "Local rating / 10" }}
                <input v-model="rating" type="number" min="0" max="10" step="0.1" :required="game.accountTracked" />
              </label>
              <button type="submit" :disabled="disableSave">Save rating</button>
            </form>
            <p v-if="game.catalog?.metadata.communityRating?.average != null">
              OmniList community
              {{ game.catalog.metadata.communityRating.average.toFixed(1) }}/10
              ({{ game.catalog.metadata.communityRating.count }} votes)
            </p>
            <template
              v-for="s in (stackSource?.catalog || game.catalog)?.metadata.sources"
              :key="s.source"
              ><p>
                {{ s.source }} · {{ s.externalId
                }}<template v-if="s.metadata.rating?.average != null">
                  · {{ s.metadata.rating.average }}/{{
                    s.metadata.rating.scale
                  }}
                  ({{ s.metadata.rating.count }} votes)</template
                ><template v-if="s.metadata.status">
                  · {{ s.metadata.status }}</template
                ><template v-if="s.metadata.releaseDate">
                  · {{ s.metadata.releaseDate }}</template
                >
              </p></template
            >
          </section>
        </div>
        <section class="panel">
          <h2>{{ game.accountTracked ? "OmniList account progress" : "Local progress" }}</h2>
          <p v-if="game.accountTracked">
            <button class="text" @click="openAccountPage">{{ game.accountPrivatePage ? 'Review page awaiting sync' : 'Open OmniList page' }} ↗</button>
            <span v-if="game.accountTracked"> · {{ game.accountNeedsDetails ? 'Page needs details' : 'Page has required details' }}</span>
            · {{ game.accountProviders?.includes('F95') ? 'F95 verified on page' : 'F95 unverified on page' }}
            · {{ game.accountProviders?.includes('VNDB') ? 'VNDB verified on page' : 'VNDB unverified on page' }}
          </p>
          <details v-if="db.account && !game.accountTracked && !game.catalog">
            <summary>Publish a public catalog placeholder</summary>
            <p>This publishes the title <strong>{{ game.title }}</strong> on a public page marked Details under review.</p>
            <button :disabled="db.busy || db.syncing" @click="run('desktop_public_placeholder', { media: game.id, title: game.title }, 'Public placeholder saved and tracking verified.')">Publish placeholder</button>
          </details>
          <p v-if="game.accountTracked">OmniList account · {{ game.accountStatus ? historyStatus(game.accountStatus) : "Status unknown" }}<template v-if="game.accountProgress != null"> · {{ game.accountProgress }}% progress</template></p>
          <p v-if="game.localPlayedVersion || game.accountPlayedVersion">Device played version {{ game.localPlayedVersion || 'Unknown' }} · Account played version {{ game.accountPlayedVersion || 'Unknown' }}</p>
          <p v-if="game.updateEvidence?.publishedVersion">Published release {{ game.updateEvidence.publishedVersion }}</p>
          <button v-if="workThread" @click="openF95Work(workThread)">Open F95 thread #{{ workThread }}</button>
          <ReleaseReminder :game="game" />
          <p v-if="game.updateEvidence?.newContentSincePlayed">New content since your played version.</p>
          <p v-if="game.updateEvidence?.newerThanInstalled">A newer release is available for your active installation.</p>
          <HistoryReview v-if="game.accountTracked" :key="game.id + db.accountGeneration" :media="game.id" />
          <p>{{ game.installed ? "Installed here" : "Not installed here" }} · {{ game.savePlayed ? "Save slots found" : game.savesFound ? "Save folder found" : "No confirmed save slots" }}</p>
          <p v-if="game.syncedCollections.length">
            Synced collections &middot; {{ game.syncedCollections.join(", ") }}
          </p>
          <p>
            {{ game.installState }}
            <template v-if="game.lastInstalledVersion">
              &middot; last installed {{ game.lastInstalledVersion }}</template
            >
          </p>
          <form class="settings-form" @submit.prevent="saveProgress">
            <label
              >State
              <select v-model="personalState">
                <option value="unstarted">Unstarted</option>
                <option value="in_progress">In progress</option>
                <option value="caught_up">Caught up</option>
                <option value="completed">Completed</option>
                <option value="dropped">Dropped</option>
                <option value="on_hold">On hold</option>
              </select></label
            >
            <label
              >Played-through release
              <input
                v-model="playedRelease"
                :required="personalState === 'caught_up'"
                maxlength="120"
            /></label>
            <button
              v-if="launchCopy?.available && launchCopy.version"
              type="button"
              @click="playedRelease = launchCopy.version"
            >
              Use {{ launchCopy.version }}
            </button>
            <label
              ><span>Release updates</span
              ><span
                ><input type="checkbox" v-model="following" /> Follow this
                game</span
              ></label
            >
            <button type="submit" :disabled="disableSave">Save progress</button>
          </form>
        </section>
        <details v-if="related.length" class="panel">
          <summary>Similar games in your library</summary>
          <div v-for="item in related" :key="item.game.id" class="line">
            <button class="quiet" @click="emit('select', item.game.id)">{{ item.game.title }}</button>
            <small>{{ item.reasons.join(" · ") }}</small>
          </div>
        </details>
        <details class="panel" :open="intent === 'category'">
          <summary>Organize this game</summary>
          <form class="settings-form" @submit.prevent="organize">
            <label
              >Aliases
              <input v-model="aliases" placeholder="Comma separated" /></label
            ><label
              >Tags
              <input v-model="tags" placeholder="Comma separated" /></label
            ><label>Collection <input v-model="collection" /></label
            ><label>Category <input ref="categoryField" v-model="category" /></label
            ><button type="submit" :disabled="db.busy">Save organization</button>
          </form>
          <button @click="chooseArtwork">Choose artwork</button>
        </details>
        <details class="panel">
          <summary>OmniList catalog</summary>
          <p
            v-for="s in game.importedSources.filter(
              (s) =>
                !game.providers.some(
                  (p) => p.provider === s.provider && p.id === s.id,
                ),
            )"
            :key="s.provider + s.id"
          >
            {{ s.provider }} {{ s.id }}
            <button
              :disabled="!db.account || db.busy"
              @click="
                run(
                  'follow_source',
                  { provider: s.provider, external_id: s.id, media: game.id },
                  'Exact provider source linked and followed.',
                )
              "
            >
              Link and follow
            </button>
          </p>
          <p v-if="game.companionLinked && !game.catalog">
            <button
              @click="
                run('catalog_refresh', { media: game.id }, 'Latest available OmniList catalog data loaded.')
              "
            >
              Load catalog metadata
            </button>
          </p>
          <p v-if="!origin && !game.catalog">
            Set the OmniList server in Settings.
          </p>
          <form v-if="origin" class="toolbar" @submit.prevent="searchCatalog">
            <input v-model="catalogQuery" aria-label="Catalog title" @input="catalogMiss = ''" /><button :disabled="db.busy">
              Search catalog
            </button>
          </form>
          <button
            v-if="origin && packageCatalogTitle && catalogMiss === game.title && catalogQuery === catalogMiss"
            type="button"
            :disabled="db.busy"
            @click="searchPackageTitle(packageCatalogTitle)"
          >
            Search package title {{ packageCatalogTitle }}
          </button>
          <div v-for="r in online" :key="r.id" class="line">
            <span>
              {{ r.title.userPreferred }}
              <small v-if="r.developer"> · {{ r.developer }}</small>
              <small v-if="r.matchedAlias"> · Alias {{ r.matchedAlias }}</small>
              <small v-if="online.filter(candidate => candidate.title.userPreferred === r.title.userPreferred).length > 1"> · ID {{ r.id }}</small>
            </span><button
              @click="
                run(
                  'catalog_link',
                  { origin, media: game.id, entity: r.id },
                  'Catalog identity linked.',
                )
              "
            >
              Link catalog entry
            </button>
          </div>
          <template v-if="game.catalog"
            ><p>
              Linked to {{ game.catalog.metadata.title.userPreferred }} · cached
              {{ game.catalog.refreshed }}
            </p>
            <div class="toolbar">
              <button
                @click="
                  run(
                    'catalog_refresh',
                    { media: game.id },
                    'Latest available OmniList catalog data loaded.',
                  )
                "
              >
                Reload catalog metadata</button
              ><button
                v-if="game.catalog.metadata.coverImage?.large"
                @click="
                  run(
                    'catalog_artwork',
                    { media: game.id },
                    'Artwork cached locally.',
                  )
                "
              >
                Cache catalog artwork</button
              >
            </div></template
          >
        </details>
      </template>
      <template v-else-if="tab === 'Installations'">
        <section class="panel" v-if="copies > 1">
          <h2>{{ copies }} installations · One game</h2>
          <p>Choose the folder Play should use. You can keep every copy. Choosing a primary leaves folders and saves in place.</p>
          <p v-if="needsPrimary">No primary selected. You can also play a specific copy once.</p>
          <p v-else>Review cleanup on another copy to see its exact path and save backup before quarantine.</p>
        </section>
        <section v-for="i in all" :key="i.id" class="panel copy-option" :aria-label="displayPath(i.path)">
          <div class="toolbar">
            <strong>{{ i.launcher ? lastPart(i.launcher).replace(/\.exe$/i,"") : i.detectedTitle }} · {{ i.version || "Unknown version" }}</strong>
            <span v-if="i.id === game.active && !needsPrimary" class="chip">{{ copies > 1 ? "Primary" : "Active" }}</span>
            <span v-if="i.id === game.newest && copies > 1" class="chip">Newest detected</span>
            <span v-if="!i.available" class="chip">Offline</span>
          </div>
          <p class="path">{{ displayPath(i.path) }}</p>
          <div class="toolbar">
            <button v-if="(copies > 1 || needsPrimary) && i.available && (needsPrimary || i.id !== game.active)"
              :disabled="db.busy || db.syncing" @click="choosePrimary(i)">Make primary</button>
            <button :disabled="!i.available || !!i.embeddedIn || !i.launcher || db.busy" @click="play(i)">
              {{ browserGame(i) ? "Play this copy in browser" : "Play this copy" }}
            </button>
            <button class="quiet" :aria-pressed="entry?.id === i.id" @click="choosePart(game.id, i.id)">{{ entry?.id === i.id ? "Showing details" : "Show details" }}</button>
            <button v-if="i.available && i.id !== game.active && i.media === active?.media && !needsPrimary && (i.details.engine || 'Ren\'Py') === 'Ren\'Py' && (active?.details.engine || 'Ren\'Py') === 'Ren\'Py'"
              @click="cleanupId = ''; previewReplacement(i.id)">Preview replacement</button>
            <button v-if="i.available && copies > 1 && game.primaryChosen && i.id !== game.active"
              :disabled="db.busy || db.syncing" @click="replacement = undefined; cleanupId = i.id">Review cleanup</button>
          </div>
          <Cleanup v-if="cleanupCopy?.id === i.id" :key="i.path" :copy="i" @close="cleanupId = ''" />
        </section>
        <section v-if="replacement" class="panel">
          <h2>Review local replacement</h2>
          <p class="path">
            {{ displayPath(replacement.from) }} →
            {{ displayPath(replacement.to) }}
          </p>
          <p>
            Current save locations will be backed up. Both installations stay
            available.
          </p>
          <p>
            Target saves ·
            {{
              replacement.proposedSaves.map(displayPath).join(", ") ||
              "Unresolved"
            }}
          </p>
          <button class="primary" @click="activateReplacement">
            Back up saves and make active
          </button>
          <button @click="replacement = undefined">Cancel</button>
        </section>
        <section v-if="entry" class="panel">
          <h2>{{ entry.version || "Unknown version" }}</h2>
          <p v-if="entry.f95Work">
            F95 work · <button @click="openF95Work(entry.f95Work.id)">{{ entry.f95Work.title }}</button>
            · {{ f95CopyStatus(entry.f95Reason) }}<template v-if="game.identity?.release && entry.f95Work.id === game.identity.id"> · {{ game.identity.release.version }} {{ game.identity.release.stale ? '(stale)' : '(checked)' }}</template>
          </p>
          <details>
            <summary>Installed version evidence</summary>
            <p>
              Version source ·
              {{ entry.details.versionSource || "Unresolved" }}
              <template v-if="entry.details.versionConfidence === 'probable'">· Unconfirmed</template>
            </p>
            <p v-if="entry.importEvidence">
              Original folder &middot; {{ entry.importEvidence.category }}
              <template v-if="entry.importEvidence.grade">
                &middot; grade {{ entry.importEvidence.grade }}</template
              >
            </p>
            <p
              v-for="v in entry.details.versionEvidence"
              :key="v.source + v.version"
            >
              {{
                v.confidence === "historical"
                  ? "Historical version"
                  : v.confidence === "engine" ? "Engine version"
                  : v.confidence === "template" ? "Template value"
                  : v.confidence === "candidate" ? "Local version candidate"
                  : v.confidence === "probable" ? "Local hint" : "Installed declaration"
              }}
              · {{ v.version }} · {{ v.source }} · {{ v.confidence }}
            </p>
          </details>
          <p class="path">{{ displayPath(entry.path) }}</p>
          <p>
            Launcher ·
            {{
              entry.launcher ? lastPart(entry.launcher) : "No launch target selected"
            }}
          </p>
          <div class="toolbar" v-if="!db.account || entry.canUnlink">
            <button v-if="!db.account"
              @click="
                grouping = true;
                match = '';
                groupTarget = '';
              "
            >
              Group with another game</button
            ><button v-if="entry.canUnlink" @click="unlink">
              Undo grouping
            </button>
          </div>
          <ManageInstallation
            :key="entry.id"
            :entry="entry"
            section="installations"
            :edit-version="intent === 'version'"
            :update-sources="updateSources"
          />
        </section>
        <details v-if="game.embedded.length">
          <summary>
            {{ game.embedded.length }} embedded platform record(s)
          </summary>
          <p>
            Legacy backup and session history is available in Saves and History.
          </p>
        </details>
      </template>
      <template v-else-if="tab === 'Saves'">
        <section class="panel" v-if="game.historical.length">
          <h2>Historical save directories</h2>
          <button :disabled="db.busy" @click="copyHistorical">
            Back up historical saves
          </button>
          <div v-for="h in game.historical" :key="h.path">
            <strong>{{ h.namespace }}</strong>
            <p class="path">
              {{ displayPath(h.path) }} ?
              {{
                h.evidence.persistent
                  ? "Persistent data observed"
                  : "Save slots observed"
              }}
            </p>
            <p>
              Historical versions ?
              {{
                [...new Set(h.evidence.versions.map((v) => v.version))].join(
                  ", ",
                ) || "Unknown"
              }}
            </p>
          </div>
        </section>
        <select
          v-if="history.length > 1"
          :value="entry?.id"
          aria-label="Select save installation"
          @change="chooseSaveCopy"
        >
          <option v-for="i in history" :value="i.id" :key="i.id">
            {{ i.embeddedIn ? "Embedded platform history · " + lastPart(i.path) : historyLabel(i) }}
          </option>
        </select>
        <section class="panel" v-if="entry">
          <h2>
            {{
              entry.available ? "Save coverage" : "Last observed save locations"
            }}
          </h2>
          <details v-if="entry.available">
            <summary>Save discovery details</summary>
            <p>{{ entry.details.coverage }}</p>
            <p v-if="entry.details.namespaceSource === 'RPA options.rpy'">
              Save namespace declared in the game’s archived options.rpy.
            </p>
            <p v-if="entry.details.playCandidate" class="path">
              Engine-default candidate {{ displayPath(entry.details.playCandidate) }}.
              Select it as a save folder if you have confirmed this game uses it.
            </p>
          </details>
          <p v-if="!entry.available">
            These paths were recorded before the installation became
            unavailable. Verified snapshots are listed below.
          </p>
          <p v-if="entry.available && !primarySave && !entry.manual.length">
            No main save folder confirmed for this copy. Review any recorded folders below or select a folder you have verified.
          </p>
          <p v-for="s in saveLocations" :key="s.path" class="path">
            <strong v-if="s.path === primarySave">{{ entry.available ? "Main detected save folder" : "Last observed main folder" }} · </strong>
            {{ displayPath(s.path) }} · {{ s.provenance === "platform namespace" ? "Ren’Py AppData / platform saves" : s.provenance === "game/saves" ? "Local installation saves" : s.provenance }}
            <template v-if="s.slots"> · {{ s.slots }} recognized save {{ s.slots === 1 ? "slot" : "slots" }}</template>
            <template v-if="s.state === 'incomplete'"> · Could not fully inspect</template>
            <template v-else-if="s.state === 'unverified'"> · Unrecognized save filenames</template>
            <template v-else-if="s.state === 'no save data found'"> · No save data found here</template>
            <template v-if="s.persistent"
              >· persistent data
              {{ entry.available ? "found" : "previously observed" }}</template
            >
          </p>
          <ManageInstallation
            v-if="entry.available"
            :key="entry.id"
            :entry="entry"
            section="saves"
          />
          <button
            v-if="entry.available && (entry.details.engine || 'Ren\'Py') === 'Ren\'Py'"
            :disabled="
              !entry.available || (!entry.saves.length && !entry.manual.length)
            "
            @click="
              run(
                'backup',
                { installation: entry.id },
                'Verified backup created.',
              )
            "
          >
            Create verified backup
          </button>
          <p v-else-if="entry.available">Save folders for this engine are checked for play evidence. Verified snapshots are currently available for Ren’Py.</p>
        </section>
        <section class="panel">
          <h2>Backups</h2>
          <p>Backups use new snapshots. Recovery puts copies in a new folder and leaves live saves unchanged.</p>
          <p v-if="backupFolder" class="path">Backup destination · {{ displayPath(backupFolder.destination) }}{{ backupFolder.available ? "" : " · unavailable" }}</p>
          <p>A snapshot on the same drive can recover from an accidental overwrite or help roll back a version. Use a separate drive for protection against drive loss.</p>
          <details>
            <summary>Advanced backup and recovery</summary>
            <p>Attach a verified OmniList save snapshot from another location.</p>
            <button @click="importBackup">Attach portable snapshot</button>
          </details>
          <p
            v-if="!entry?.snapshots.length && !game.historicalSnapshots.length"
          >
            No backups yet.
          </p>
          <div
            v-for="s in [
              ...(entry?.snapshots || []),
              ...game.historicalSnapshots,
            ]"
            :key="s.id"
            class="line"
          >
            <span>{{ s.created }} UTC · {{ s.fileCount }} files<template v-if="s.preoperation"> · {{ s.pinned ? 'Pinned operation backup' : 'Operation backup' }}</template></span
            ><button @click="inspect(s.id)">Preview recovery</button>
            <button v-if="s.preoperation" @click="run('pin_preoperation_snapshot', { snapshot: s.id, pinned: !s.pinned }, s.pinned ? 'Operation backup unpinned.' : 'Operation backup pinned.')">{{ s.pinned ? 'Unpin' : 'Pin backup' }}</button>
          </div>
          <div v-if="preview">
            <p class="path">Backup stored at · {{ displayPath(preview.snapshotLocation) }}</p>
            <p class="path">Default recovery folder · {{ displayPath(preview.defaultRecoveryFolder) }}</p>
            <ol start="0">
              <li v-for="p in preview.manifest.locations" :key="p">
                {{ displayPath(p) }}
              </li>
            </ol>
            <details>
              <summary>{{ preview.manifest.files.length }} files</summary>
              <ul>
                <li
                  v-for="f in preview.manifest.files"
                  :key="f.location + '/' + f.relative"
                >
                  {{ f.location }}/{{ f.relative }} · {{ f.bytes }} B
                </li>
              </ul>
            </details>
            <div class="toolbar">
              <label
                >Files to recover
                <select v-model="recoveryMode">
                  <option value="all">All save-directory files</option>
                  <option value="slots">Ordinary save files</option>
                  <option value="persistent">Persistent data</option>
                </select></label
              ><button @click="recover">Create recovery copy</button
              ><button @click="recoverTo">Choose recovery folder</button>
            </div>
          </div>
        </section>
      </template>
      <template v-else>
        <label v-if="history.length > 1" class="history-filter">Installation history
          <select v-model="historyInstallation">
            <option value="">All copies</option>
            <option v-for="i in history" :value="i.id" :key="i.id">{{ historyLabel(i) }}</option>
          </select>
        </label>
        <section class="panel">
          <h2>Observed sessions</h2>
          <p v-if="!rows.length">No observed sessions.</p>
          <div v-for="s in rows" :key="s.id" class="line">
            <span
              >{{ s.started }} UTC · {{ s.folder }} ·
              {{ s.seconds === null ? s.state : s.seconds + " sec confirmed" }}
              <small v-if="s.backup">{{
                s.backup.startsWith("Verified ") ? "Verified backup" : s.backup
              }}</small></span
            >
            <button
              v-if="
                ['observer lost', 'launcher ended; game exit unknown'].includes(
                  s.state,
                )
              "
              @click="
                run(
                  'acknowledge_exit',
                  { session: s.id },
                  'Recorded your confirmation.',
                )
              "
            >
              Game closed
            </button>
          </div>
        </section>
        <section class="panel">
          <h2>Recorded installation versions</h2>
          <p>
            {{
              [...new Set(shownHistory.flatMap((i) => i.versions))].join(", ") ||
              "Unknown"
            }}
          </p>
          <p v-for="(launch, index) in pastLaunches" :key="index">
            {{ launch.time }} UTC &middot; {{ launch.browser ? "Opened in browser" : "Launcher started" }} &middot;
            {{ launch.folder }}
          </p>
        </section>
      </template>
    </div>
    <dialog :open="grouping" v-if="grouping" class="dialog">
      <h2>Group installations</h2>
      <p>Choose the same work to group this copy. Each path, launcher and installed version is kept. You can undo the grouping.</p>
      <input
        v-model="match"
        autofocus
        placeholder="Search candidate titles"
        aria-label="Search candidate titles"
      />
      <div class="candidate-list">
        <label v-for="m in candidateList" :key="m.id" class="line"
          ><input type="radio" v-model="groupTarget" :value="m.id" />
          {{ m.title }} · {{ m.installations.length }}
          {{ m.installations.length === 1 ? "copy" : "copies" }}</label
        >
      </div>
      <div class="toolbar">
        <button @click="grouping = false">Cancel</button
        ><button
          v-if="entry?.candidates.some((c) => c.media === groupTarget)"
          @click="dismissCandidate"
        >
          Keep separate</button
        ><button class="primary" :disabled="!groupTarget" @click="group">
          Confirm grouping
        </button>
      </div>
    </dialog>
  </section>
</template>
