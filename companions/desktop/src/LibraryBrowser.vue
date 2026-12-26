<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { action, deferredRelease, displayPath, lastPart, type LibraryAction, type Media, useLibrary, published, tagsFor, threadFor, titleSearchKey } from "./library";
import Cover from "./Cover.vue";
import { pageMatches, familyMatches, reviewIds, reviewQueue, type ExternalMatch, type ExternalState } from "./externalMatches";
import { matchesGame, ratingFor } from "./gameFilters";
import { displayName, libraryFamilies, sharedF95Pages, groupResults, hasProvider, hasMetadata, knownPublication,
  installationsFor, physicalCount, playableChoices, installationTerms } from "./workFamilies";
import F95Account from "./F95Account.vue";
import { lookupLabels, lookupState, sourceLabels, matchesSource, playLabel, vndbLabels, vndbState } from "./pageDiagnostics";
const props = defineProps<{ openedTitle?: string }>();
const mode = defineModel<string>("mode", { required: true });
const emit = defineEmits<{ select: [Media, LibraryAction?, string?]; match: [Media] }>();
const db = useLibrary();
const menu = shallowRef<{ media: Media; anchor: HTMLElement; x: number; y: number }>();
const menuPanel = ref<HTMLElement>();
const menuEntry = computed(() => {
  const media = menu.value?.media;
  if (!media) return;
  return db.entries.find((entry) => entry.available && entry.id === (media.active || media.installations[0]));
});
const canRevealSaves = computed(() => menuEntry.value && (
  menuEntry.value.summary ? menuEntry.value.canRevealSave :
    !menuEntry.value.manual.length && menuEntry.value.details.primarySave
));

async function showMenu(event: MouseEvent | KeyboardEvent, media: Media) {
  const row = event.currentTarget as HTMLElement;
  const anchor = row.matches(".game-title") ? row : row.querySelector<HTMLElement>(".game-title");
  if (!anchor) return;
  event.preventDefault();
  const rect = anchor.getBoundingClientRect();
  const pointer = event instanceof MouseEvent && (event.clientX || event.clientY);
  menu.value = { media, anchor, x: pointer ? event.clientX : rect.left,
    y: pointer ? event.clientY : rect.bottom };
  await nextTick();
  const panel = menuPanel.value;
  if (!panel || !menu.value) return;
  panel.style.left = Math.max(4, Math.min(menu.value.x, window.innerWidth - panel.offsetWidth - 4)) + "px";
  panel.style.top = Math.max(4, Math.min(menu.value.y, window.innerHeight - panel.offsetHeight - 4)) + "px";
  panel.querySelector("button")?.focus();
}
function menuKey(event: KeyboardEvent, media: Media) {
  if (stackSize(media) > 1) return;
  if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) void showMenu(event, media);
}
function closeMenu(restore: boolean) {
  const anchor = menu.value?.anchor;
  menu.value = undefined;
  if (restore) anchor?.focus();
}
function navigateMenu(event: KeyboardEvent) {
  if (event.key === "Escape" || event.key === "Tab") {
    if (event.key === "Escape") event.preventDefault();
    closeMenu(true);
    return;
  }
  const keys = ["ArrowDown", "ArrowUp", "Home", "End"];
  if (!keys.includes(event.key)) return;
  const buttons = Array.from(menuPanel.value?.querySelectorAll("button") || []);
  const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
  const last = buttons.length - 1;
  const next = event.key === "Home" ? 0 : event.key === "End" ? last :
    event.key === "ArrowDown" ? (current + 1) % buttons.length : (current <= 0 ? last : current - 1);
  event.preventDefault();
  buttons[next]?.focus();
}
function openAction(intent?: LibraryAction) {
  const media = menu.value?.media;
  closeMenu(true);
  if (media) emit("select", media, intent);
}
function reveal(saves: boolean) {
  const installation = menuEntry.value?.id;
  closeMenu(true);
  if (installation) db.run(async () => {
    await action("reveal_installation", { installation, saves });
    return "";
  });
}
const search = ref(""),
  sort = ref("title"),
  descending = ref(false);
const state = ref(""),
  reviewReason = ref(""),
  category = ref(""),
  collection = ref(""),
  development = ref(""),
  version = ref(""),
  engine = ref(""),
  played = ref("");
const include = ref<string[]>([]),
  exclude = ref<string[]>([]);
const quick = ref("");
const ratingMin = ref(""), ratingMax = ref(""), status = ref("");
const source = ref("");
const lookup = ref("");
const vndb = ref("");
const diagnostics = ref(false);
const pageDetail = ref("");
const selected = ref(new Set<string>());
const fields = [
  "Installed",
  "Latest",
  "State",
  "Rating",
  "Last played",
  "Playtime",
] as const;
const labels: Record<string, string> = {
  title: "Title",
  rating: "My rating",
  community: "Community rating",
  date: "Release date",
  played: "Last played",
  seconds: "Playtime",
  copies: "Installations",
  vndbVotes: "VNDB vote count",
  f95Votes: "F95 vote count",
};
const columns = ref<string[]>(
  JSON.parse(
    localStorage.getItem("library-columns") ||
      '["Installed","Latest","State","Rating","Last played"]',
  ),
);
watch(mode, reset);
watch(columns, (c) =>
  localStorage.setItem("library-columns", JSON.stringify(c)),
);
const sources = (m: Media) => m.catalog?.metadata.sources || [];
const unique = (items: string[]) =>
  [...new Set(items.filter(Boolean))].sort((a, b) => a.localeCompare(b));
const enginesByTitle = computed(() => {
  const observed = new Map<string, { available: boolean; engines: Set<string> }>();
  for (const entry of db.entries) {
    if (entry.embeddedIn) continue;
    let title = observed.get(entry.media);
    if (!title || (entry.available && !title.available)) {
      title = { available: entry.available, engines: new Set() };
      observed.set(entry.media, title);
    }
    const detected = entry.details.engine;
    if (detected && (entry.available || !title.available)) title.engines.add(detected);
  }
  return observed;
});
const engines = computed(() =>
  unique([...enginesByTitle.value.values()].flatMap((title) => [...title.engines])),
);
const unknownEngine = computed(() =>
  db.media.some((title) => !enginesByTitle.value.get(title.id)?.engines.size),
);
watch([engines, unknownEngine], ([detected, hasUnknown]) => {
  if (engine.value && !detected.includes(engine.value) && !(engine.value === "unknown" && hasUnknown)) {
    engine.value = "";
  }
});
const installationF95Links = computed(() => {
  const threads = new Map<string, Set<string>>();
  for (const entry of db.entries) {
    if (entry.embeddedIn || !entry.available || !entry.f95Work?.id ||
      !["confirmed_thread", "bundled_thread", "recorded_link"].includes(entry.f95Reason || "")) continue;
    const links = threads.get(entry.media) ?? new Set<string>();
    links.add(entry.f95Work.id);
    threads.set(entry.media, links);
  }
  return threads;
});
function linkedToF95(title: Media) {
  return threadFor(title, installationF95Links.value.get(title.id));
}
// Installation records can outlive a removed copy or an unplugged drive.
const entryIndex = computed(() => new Map(db.entries.map(e => [e.id,e])));
const copiesOf = (game: Media) => installationsFor(game, entryIndex.value);
const copyCounts = computed(() => new Map(db.media.map(game => [game.id, physicalCount(copiesOf(game))])));
const copies = (game: Media) => copyCounts.value.get(game.id) ?? 0;
async function openThread(title: Media) {
  const id = linkedToF95(title);
  closeMenu(true);
  if (!id) return;
  try { await invoke("f95_open_thread", { id }); }
  catch (error) { db.message = String(error); }
}
const tags = computed(() => unique(db.media.flatMap(tagsFor)));
const categories = computed(() =>
  unique(db.media.map((m) => m.details?.category || "")),
);
const collections = computed(() =>
  unique(
    db.media.flatMap((m) => [
      m.details?.collection || "",
      ...m.syncedCollections,
    ]),
  ),
);
const statuses = computed(() =>
  unique(
    db.media.flatMap((m) => sources(m).map((s) => s.metadata.status || "")),
  ),
);
const reasons = computed(() => unique(db.media.flatMap((m) => m.review)));
const collator = new Intl.Collator(undefined, {
  sensitivity: "base",
  numeric: true,
});
const sortTitle = (name: string) => name.replace(/^[^\p{L}\p{N}]+/u, "") || name;
const compareTitles = (a: string, b: string) =>
  collator.compare(sortTitle(a), sortTitle(b)) || collator.compare(a, b);
// Index aliases per installation ID. An exact account page can contain
// several local media IDs, and only the current record has full details.
const installationNames = computed(() => new Map(db.entries.map(entry => [
  entry.id, installationTerms(entry).map(titleSearchKey),
])));
function matchingCopies(m: Media, q: string) {
  return copiesOf(m).filter(entry => installationNames.value.get(entry.id)?.some(term => term.includes(q)));
}
const value = (m: Media): string | number | null => {
  switch (sort.value) {
    case "rating":
      return ratingFor(m);
    case "community":
      return m.catalog?.metadata.communityRating?.average ?? null;
    case "vndbVotes":
      return (
        sources(m).find((s) => s.source === "VNDB")?.metadata.rating?.count ??
        null
      );
    case "f95Votes":
      return (
        sources(m).find((s) => s.source === "F95")?.metadata.rating?.count ??
        null
      );
    case "date":
      return (
        sources(m).find((s) => s.metadata.releaseDate)?.metadata.releaseDate ??
        null
      );
    case "played":
      return m.lastPlayed;
    case "seconds":
      return m.seconds;
    case "copies":
      return copies(m);
    default:
      return displayName(m);
  }
};
// Search and advanced filters define the pool each quick view can draw from.
// Compute the options and the active rows from the same predicates.
const scope = computed(() => db.media);
const families = computed(() => libraryFamilies(db.media,db.entries));
// A card can represent several account pages, or a single page with several
// chapters. Count only physical copies. Choosing a primary or cleaning up
// stays within the original page and never reaches a sibling chapter.
const groupedCopies = computed(() => {
  const totals = new Map<string,number>();
  for (const family of new Set(families.value.values())) {
    if (!family.grouped) continue;
    const count = physicalCount(family.games.flatMap(copiesOf));
    for (const game of family.games) totals.set(game.id,count);
  }
  return totals;
});
const multipart = computed(() => new Set(db.media.filter(m =>
  copies(m) > 1 && playableChoices([m],copiesOf(m)).parts > 1).map(m => m.id)));
const sharedPages = computed(() => sharedF95Pages(db.media));
const showEach = ref(false);
const basePool = computed(() => {
  const q = titleSearchKey(search.value);
  return scope.value.filter((m) => {
    if (reviewReason.value && !m.review.includes(reviewReason.value))
      return false;
    const matches = [
      m.title, displayName(m), m.storedTitle || "", m.identity?.title || "", m.identity?.id || "", m.identity?.creator || "",
      ...m.aliases,
      ...(m.details?.aliases || []),
      ...sources(m).flatMap((s) => [
        s.metadata.title || "",
        ...(s.metadata.aliases || []),
      ]),
    ];
    if (q && !matches.some((t) => titleSearchKey(t).includes(q)) && !matchingCopies(m,q).length)
      return false;
    if (
      (state.value === "installed" && !m.installed) ||
      (state.value === "unavailable" && m.installState !== "unavailable") ||
      (state.value === "uninstalled" && !matchesGame(m, "uninstalled")) ||
      (state.value === "update" && !m.update)
    )
      return false;
    const rating = ratingFor(m);
    if ((ratingMin.value && (rating == null || rating < Number(ratingMin.value))) ||
        (ratingMax.value && (rating == null || rating > Number(ratingMax.value)))) return false;
    if (status.value && (!m.accountTracked || m.accountStatus !== status.value)) return false;
    if (
      (version.value === "unknown" && m.version) ||
      (version.value === "known" && !m.version)
    )
      return false;
    if (engine.value) {
      const detected = enginesByTitle.value.get(m.id)?.engines;
      if (engine.value === "unknown" ? detected?.size : !detected?.has(engine.value)) return false;
    }
    if (
      (played.value === "played" && !m.lastPlayed) ||
      (played.value === "never" && m.lastPlayed)
    )
      return false;
    if (
      (category.value && m.details?.category !== category.value) ||
      (collection.value &&
        m.details?.collection !== collection.value &&
        !m.syncedCollections.includes(collection.value))
    )
      return false;
    if (
      development.value &&
      !sources(m).some((s) => s.metadata.status === development.value)
    )
      return false;
    const mt = tagsFor(m);
    return (
      include.value.every((t) => mt.includes(t)) &&
      !exclude.value.some((t) => mt.includes(t))
    );
  });
});
const completed = (m: Media) => ["completed", "caught_up", "caught-up"].includes(m.accountStatus || m.personalState);
const newer = (m: Media) => m.releaseState === "newer" && !deferredRelease(m);
type View = { id: string; label: string; account?: boolean; match: (m: Media) => boolean };
const diagnosticViews: View[] = [
  { id: "", label: "Any page or installation", match: () => true },
  { id: "with-data", label: "Page has required details", account: true, match: m => !!m.accountTracked && !m.accountNeedsDetails },
  { id: "without-data", label: "Page needs details", account: true, match: m => !!m.accountTracked && !!m.accountNeedsDetails },
  { id: "unbound", label: "No My List entry on this device", account: true, match: m => !m.accountTracked },
  { id: "source-confirmed", label: "F95 confirmed locally", match: m => !!m.identity?.local },
  { id: "source-suggested", label: "F95 suggested", match: m => m.identity?.state === "suggestion" },
  { id: "shared-f95", label: "Multiple pages for one F95 ID", match: m => sharedPages.value.has(m.id) },
  { id: "missing-provider", label: "Installed · no confirmed provider", match: m => m.installed && !hasProvider(m) },
  { id: "no-id", label: "Installed · no provider ID selected", match: m => m.installed && !hasProvider(m) && !m.identity?.id && m.identity?.state !== "conflict" },
  { id: "metadata", label: "Provider details saved locally", match: hasMetadata },
  { id: "no-metadata", label: "No provider details saved locally", match: m => !hasMetadata(m) },
  { id: "published", label: "Known published version", match: knownPublication },
  { id: "comparable", label: "Release compared", match: m => !!m.updateEvidence && m.updateEvidence.newerThanInstalled != null },
];
const activeDetail = computed(() => diagnosticViews.find(v => v.id === pageDetail.value) ?? diagnosticViews[0]);
const byPage = computed(() => pageMatches(db.media, copiesOf));
const byGame = computed(() => familyMatches(byPage.value, families.value, new Set(basePool.value.map(m => m.id))));
const matches = computed(() => expanded.value ? byPage.value : byGame.value);
const external = (state: ExternalState) => (m:Media) => matches.value.get(m.id)?.state === state;
const queues = [
  { id:"multiple", label:"Choose between F95 matches", help:"Compare the developer and screenshots, then select the listing for your installation." },
  { id:"single", label:"Check one F95 match", help:"One listing fits the title or file evidence. Open the game to check it and confirm." },
  { id:"vndb", label:"Compare VNDB candidates", help:"No clear F95 listing. Compare VNDB titles and developers for an alternate name or edition." },
  { id:"conflict", label:"Resolve link conflicts", help:"Compare saved links, separate pages or parts of a series." },
  { id:"research", label:"Research missing matches", help:"Both F95 and VNDB returned no match. Check the original title and developer, or enter a thread ID." },
  { id:"pending", label:"Incomplete lookups", help:"At least one source still needs a search, a retry or an installation to check." },
];
const queue = computed(() => queues.find(q => "queue-" + q.id === quick.value));
const reviewing = computed(() => !!queue.value || quick.value === "match-review" || quick.value === "match-unlinked");
function queueReason(match?: ExternalMatch) {
  if (!match) return "";
  const ids = reviewIds(match.copy);
  switch (reviewQueue(match)) {
    case "multiple": return ids.length + " F95 matches · Compare listings";
    case "single": return "Check F95 #" + ids[0];
    case "research": return "No match on F95 or VNDB";
    case "pending": return [lookupLabels[lookupState(match.target)],"VNDB · " + vndbLabels[vndbState(match.target)]].join(" · ");
    default: return match.reason;
  }
}
const views: View[] = [
  { id: "", label: "Quick views · All games", match: () => true },
  { id: "match-linked", label: "Linked", match: external("linked") },
  { id: "match-review", label: "Needs review", match: external("review") },
  { id: "match-unlinked", label: "Unlinked", match: external("unlinked") },
  ...queues.map(q => ({id:"queue-" + q.id, label:q.label,
    match:(m:Media) => reviewQueue(matches.value.get(m.id)!) === q.id})),
  { id: "account", label: "On My List", account: true, match: m => !!m.accountTracked },
  { id: "related", label: "Related releases", match: m => (families.value.has(m.id) && !families.value.get(m.id)?.earlierRecord) || multipart.value.has(m.id) },
  { id: "pending", label: "Pending account edits", match: m => !!m.pendingEdits?.length },
  { id: "installed", label: "Installed", match: m => matchesGame(m, "installed") },
  { id: "multiple", label: "Multiple installations", match: m => (!separateRows.value && (groupedCopies.value.get(m.id) ?? 0) > 1) || copies(m) > 1 },
  { id: "choose-primary", label: "Choose primary installation", match: m => (copies(m) > 1 || m.installed && !!m.primaryMissing) && !m.primaryChosen },
  { id: "uninstalled", label: "Not installed", match: m => matchesGame(m, "uninstalled") },
  { id: "unavailable", label: "Unavailable on disk", match: m => m.installState === "unavailable" },
  { id: "planning", label: "Plan to Play", account: true, match: m => !!m.accountTracked && m.accountStatus === "planning" },
  { id: "played", label: "Played", match: m => matchesGame(m, "played") },
  { id: "unstarted", label: "Unstarted", match: m => matchesGame(m, "unstarted") },
  { id: "unrated", label: "Unrated", match: m => matchesGame(m, "unrated") },
  { id: "save-played", label: "Save slots found", match: m => !!m.savePlayed },
  { id: "update", label: "Update available", match: m => !!m.update || newer(m) },
  { id: "unresolved", label: "Local issues", match: m => m.review.length > 0 },
  { id: "rated", label: "Rated", match: m => ratingFor(m) != null },
  { id: "completed", label: "Completed or caught up", match: completed },
  { id: "newer", label: "New published release", match: newer },
  { id: "later", label: "Skipped and snoozed releases", match: m => !!deferredRelease(m) },
  { id: "saves", label: "Unresolved saves", match: m => m.review.includes("Unresolved saves") },
  { id: "history", label: "Save evidence · no current install", match: m =>
    !m.installed && !!(m.hasHistory || m.historical?.length || m.savesFound) },
  { id: "cleanup", label: "Cleanup candidates", match: m => m.installed && (copies(m) > 1 || completed(m)) },
];
// Facets use the same pool as the visible rows, excluding only their own
// constraint. The source and lookup axes answer different questions.
const inSource = (m: Media) => matchesSource(m, source.value);
const inLookup = (m: Media) => !lookup.value || lookupState(m) === lookup.value;
const inVndb = (m: Media) => !vndb.value || vndbState(m) === vndb.value;
const detailPool = computed(() => basePool.value.filter(activeDetail.value.match));
const pool = computed(() => detailPool.value.filter(m => inSource(m) && inLookup(m) && inVndb(m)));
const diagnosticsActive = computed(() => !!(pageDetail.value || lookup.value || source.value || vndb.value));
const separateRows = computed(() => diagnosticsActive.value || showEach.value || selected.value.size > 0);
const expanded = separateRows;
function visibleCount(rows: Media[]) {
  if (separateRows.value || !families.value.size) return rows.length;
  const seen = new Set<string>();
  let total = rows.length;
  for (const game of rows) {
    const family = families.value.get(game.id);
    if (!family?.grouped) continue;
    if (seen.has(family.id)) total--;
    else seen.add(family.id);
  }
  return total;
}
// Offline rows still show what was verified for this account. A missing
// record on an unfinished refresh cannot establish that a game is unlinked.
const savedAccount = computed(() => !!db.account && scope.value.some(m => m.accountTracked));
const canShowAccount = computed(() => !db.syncFailed || savedAccount.value);
const choices = computed(() => views
  .map(view => {
    const disabled = (!canShowAccount.value && (!!view.account || diagnosticsActive.value)) ||
      (db.syncFailed && (pageDetail.value === "unbound" || source.value === "unlinked"));
    return { ...view, disabled, games: disabled ? [] : pool.value.filter(view.match) };
  }));
const current = computed(() => choices.value.find(view => view.id === quick.value) ?? choices.value[0]);
const counts = computed(() => new Map(choices.value.map(view => [view.id,visibleCount(view.games)])));
const total = computed(() => visibleCount(scope.value));
// Choosing any diagnostic expands families. Count the pages its selection
// will show, including when the current view still displays a mixed family.
const pageQuickMatch = computed(() => {
  if (queue.value) {
    const id = queue.value.id;
    return (m:Media) => reviewQueue(byPage.value.get(m.id)!) === id;
  }
  if (quick.value.startsWith("match-")) {
    const state = quick.value.slice(6);
    return (m: Media) => byPage.value.get(m.id)?.state === state;
  }
  if (quick.value === "multiple") return (m: Media) => copies(m) > 1;
  return current.value.match;
});
function facet(labels: Record<string,string>, matches: (m: Media) => boolean, accepts: (m: Media, id: string) => boolean) {
  const rows = detailPool.value.filter(m => pageQuickMatch.value(m) && matches(m));
  return Object.entries(labels).map(([id, label]) => ({
    id, label, count: id ? rows.filter(m => accepts(m, id)).length : rows.length,
  }));
}
const detailsAvailable = computed(() => {
  const rows = basePool.value.filter(m => inLookup(m) && inVndb(m) && inSource(m)
    && pageQuickMatch.value(m));
  return diagnosticViews.map(view => ({ ...view, count:rows.filter(view.match).length }));
});
const sourcesAvailable = computed(() => facet(sourceLabels, m => inLookup(m) && inVndb(m), matchesSource));
const lookupsAvailable = computed(() => facet(lookupLabels, m => inSource(m) && inVndb(m), (m,id) => lookupState(m) === id));
const vndbAvailable = computed(() => facet(vndbLabels, m => inSource(m) && inLookup(m), (m,id) => vndbState(m) === id));
const results = computed(() => {
  return current.value.games.slice().sort((a, b) => {
    const x = value(a),
      y = value(b);
    if (x === null || y === null)
      return (
        Number(x === null) - Number(y === null) ||
        compareTitles(displayName(a), displayName(b))
      );
    const order =
      typeof x === "number" && typeof y === "number"
        ? x - y
        : sort.value === "title" ? compareTitles(String(x), String(y)) : collator.compare(String(x), String(y));
    return (
      (descending.value ? -order : order) ||
      compareTitles(displayName(a), displayName(b))
    );
  });
});
const summary = computed(() => {
  const rows = results.value;
  const tracked = rows.filter(m => m.accountTracked);
  // A filter for earlier records must describe the old record itself. A
  // collapsed pair always shows the current game and its own link status.
  const externalCount = {linked:0, review:0, unlinked:0};
  for (const game of shown.value) {
    const earlier = families.value.get(game.id)?.earlierRecord === game.id;
    const match = (earlier ? byPage.value : matches.value).get(game.id);
    if (match) externalCount[match.state]++;
  }
  return {
    ...externalCount,
    complete: tracked.filter(m => !m.accountNeedsDetails).length,
    f95: tracked.filter(m => matchesSource(m, "f95-data")).length,
    vndb: tracked.filter(m => matchesSource(m, "vndb-data")).length,
    incomplete: tracked.filter(m => m.accountNeedsDetails).length,
    installed: visibleCount(rows.filter(m => m.installed)),
    copies: physicalCount(rows.flatMap(copiesOf)),
    unbound: rows.length - tracked.length,
    unboundInstalled: rows.filter(m => !m.accountTracked && m.installed).length,
  };
});
const grouped = computed(() => groupResults(results.value, families.value,expanded.value));
const shown = computed(() => grouped.value.shown);
const stackSize = (m: Media) => grouped.value.stacks.get(m.id)?.length ?? 0;
const stackTitle = (m: Media) => stackSize(m) ? families.value.get(m.id)?.title || displayName(m) : displayName(m);
const partInfo = computed(() => {
  const counts = new Map<string,{parts:number; copies:number}>();
  for (const m of shown.value) {
    const stack = grouped.value.stacks.get(m.id);
    if (stack && families.value.get(m.id)?.earlierRecord) continue;
    if (!stack && copies(m)<2) continue;
    const members = stack ?? [m];
    const {parts,copies:count} = playableChoices(members,members.flatMap(copiesOf));
    counts.set(m.id,{parts,copies:count});
  }
  return counts;
});
function reviewTarget(m: Media) {
  const match = matches.value.get(m.id);
  return match?.state === "review" ? match : undefined;
}
function selectGame(m: Media) {
  const question = reviewing.value ? reviewTarget(m) : undefined;
  const q = titleSearchKey(search.value);
  // A search may have matched a linked chapter of a mixed series. Keep
  // the card's review action on the chapter that actually needs a decision.
  if (q && !question) {
    const stack = families.value.get(m.id)?.earlierRecord ? [m] : grouped.value.stacks.get(m.id) ?? [m];
    const hits = stack.flatMap(game =>
      matchingCopies(game,q).map(copy => ({game,copy})));
    if (hits.length === 1) {
      emit("select", hits[0].game, undefined, hits[0].copy.id);
      return;
    }
  }
  const target = question?.target ?? m;
  if (question?.copy && question.copy.media && (target.installations.includes(question.copy.id) ||
      target.localMediaIds?.includes(question.copy.media))) {
    emit("select",target,undefined,question.copy.id);
    return;
  }
  // A unique alias can match the page without matching the executable.
  // Retain the filtered page when its sibling is the preferred release.
  if ((!stackSize(m) || reviewing.value) && families.value.get(target.id)?.grouped &&
      !target.primaryMissing && target.installations.length === 1) {
    emit("select", target, undefined, target.installations[0]);
    return;
  }
  emit("select", target);
}
const isOpen = (m: Media) => m.id === props.openedTitle || grouped.value.stacks.get(m.id)?.some(g => g.id === props.openedTitle);
const selectedResults = computed(() => results.value.filter(m => selected.value.has(m.id)));
watch([quick, pageDetail, source, lookup, vndb], () => { selected.value = new Set(); });
watch(results, () => {
  if (selectedResults.value.length !== selected.value.size)
    selected.value = new Set(selectedResults.value.map(m => m.id));
});
const filters = [search, pageDetail, source, lookup, vndb, state, reviewReason, category, collection, development, version, engine, played, ratingMin, ratingMax, status];
const constrained = computed(() =>
  filters.some(field => field.value) || include.value.length > 0 || exclude.value.length > 0,
);
function clearFilters() {
  for (const field of filters) field.value = "";
  include.value = [];
  exclude.value = [];
  quick.value = "";
  selected.value = new Set();
}
const viewport = ref<HTMLElement>(),
  top = ref(0),
  height = ref(640),
  width = ref(1000);
const gridColumns = computed(() => Math.max(1, Math.round(width.value / 292)));
const perRow = computed(() => (mode.value === "grid" ? gridColumns.value : 1));
const rowHeight = computed(() => {
  if (mode.value !== "grid") return mode.value === "sidebar" ? 49 : 38;
  // Each virtual cell reserves a 12px gutter, a 1px border and 52px for both text lines.
  const imageWidth = width.value / gridColumns.value - 14;
  return Math.round(imageWidth / 2.5) + 66;
});
const start = computed(() =>
  Math.max(0, Math.floor(top.value / rowHeight.value) - 3),
);
const end = computed(() =>
  Math.min(
    Math.ceil(shown.value.length / perRow.value),
    Math.ceil((top.value + height.value) / rowHeight.value) + 3,
  ),
);
const visible = computed(() =>
  shown.value.slice(start.value * perRow.value, end.value * perRow.value),
);
const updateVersions = computed(() => {
  const available = new Map(db.entries.filter((entry) => entry.available).map((entry) => [entry.id, entry.version]));
  const updates = new Map<string, { from: string; to: string; label: string }>();
  for (const title of db.media) {
    if (!title.installed || !title.version) continue;
    const local = title.update ? available.get(title.update) : null;
    const published = title.updateEvidence?.newerThanInstalled && !deferredRelease(title) ? title.updateEvidence.publishedVersion : null;
    const usePublished = published && (title.releaseState === "newer" || !local);
    const to = usePublished ? published : local;
    if (to) updates.set(title.id, {
      from: title.version,
      to,
      label: `Installed ${title.version}. ${usePublished ? "Published update" : "Newer copy on disk"} ${to}`,
    });
  }
  return updates;
});
let observer: ResizeObserver | undefined;
function reset() {
  if (viewport.value) viewport.value.scrollTop = 0;
  top.value = 0;
}
watch(
  [
    search,
    quick,
    source,
    lookup,
    vndb,
    sort,
    descending,
    state,
    reviewReason,
    category,
    collection,
    development,
    version,
    engine,
    played,
    include,
    exclude,
    status, ratingMin, ratingMax,
  ],
  reset,
);
onMounted(() => {
  observer = new ResizeObserver(([entry]) => {
    if (!entry.contentRect.width) return;
    const oldColumns = perRow.value;
    const oldHeight = rowHeight.value;
    width.value = entry.contentRect.width;
    height.value = entry.contentRect.height;
    if (mode.value === "grid" && top.value > 0 &&
        (oldColumns !== perRow.value || oldHeight !== rowHeight.value)) {
      // Keep the first visible game on screen when the window changes shape.
      const first = Math.floor(top.value / oldHeight) * oldColumns;
      const offset = (top.value % oldHeight) / oldHeight;
      top.value = (Math.floor(first / perRow.value) + offset) * rowHeight.value;
      nextTick(() => {
        if (viewport.value) viewport.value.scrollTop = top.value;
      });
    }
  });
  if (viewport.value) observer.observe(viewport.value);
});
onUnmounted(() => observer?.disconnect());
function toggle(id: string) {
  const next = new Set(selected.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  selected.value = next;
}
function selectMatches() {
  selected.value = new Set(results.value.map((m) => m.id));
}
function cp(m: Media, field: string) {
  switch (field) {
    case "Installed":
      return m.installed ? m.version || "Unknown version" : m.installState === "unavailable" ? "Unavailable on disk" : "Not installed here";
    case "Latest":
      return (
        published(m)
          .map((s) => s.version)
          .join(" · ") || "—"
      );
    case "State":
      return playLabel(m);
    case "Rating":
      return ratingFor(m) === null ? "—" : ratingFor(m) + "/10";
    case "Last played":
      return m.lastPlayed?.slice(0, 10) || "—";
    default:
      return m.seconds ? Math.round(m.seconds / 60) + " min" : "—";
  }
}
</script>
<template>
  <section class="page library-page">
    <div class="page-heading">
      <div>
        <h1>Library</h1>
        <p role="status">
          <strong v-if="quick">{{ current.label }} · </strong>
          <template v-if="current.disabled">Account status unknown</template>
          <template v-else>
            {{ shown.length.toLocaleString() }}
            <template v-if="quick"> of {{ total.toLocaleString() }}</template>
            {{ expanded ? ((quick ? total : shown.length) === 1 ? "entry" : "entries") : ((quick ? total : shown.length) === 1 ? "game" : "games") }}
            <span v-if="results.length">
              · {{ summary.installed.toLocaleString() }} installed
              <template v-if="summary.copies !== summary.installed"> · {{ summary.copies.toLocaleString() }} copies</template>
              <span title="An external link is a confirmed F95 or VNDB identity. Mixed or conflicting evidence goes to review.">
                · {{ summary.linked.toLocaleString() }} linked · {{ summary.review.toLocaleString() }} need review · {{ summary.unlinked.toLocaleString() }} unlinked
              </span>
            </span>
          </template>
        </p>
        <small v-if="db.syncFailed && savedAccount" role="status">Showing saved account data. Counts may change when sync finishes.</small>
        <small v-if="pageDetail === 'without-data'">Page completion is separate from identification. A game can already have a confirmed F95 ID, title, developer or cover.</small>
        <small v-if="pageDetail === 'unbound' && !current.disabled">No My List entry was found on this device. A provider link can still exist.</small>
        <small v-if="pageDetail === 'shared-f95'">Each result has a separate OmniList page. Check the editions and their sources in Review matches before making changes.</small>
        <small v-if="pageDetail === 'source-suggested'">These are saved F95 suggestions. Check the work and edition before confirming.</small>
      <small v-if="pageDetail === 'published'">Includes stale versions. Choose Release compared for comparable installation and release versions.</small>
      <small v-if="pageDetail === 'metadata'">Looks for details such as a developer, tags or a description. Suggested matches can qualify.</small>
      <small v-if="pageDetail === 'no-metadata'">Desktop has no cached description, developer or similar provider details. The OmniList page may still have details and verified links.</small>
      <small v-if="quick === 'unresolved'">These games have issues on this PC. Use Filters → Local issue to narrow the list.</small>
        <small v-if="quick === 'match-linked'">Confirmed on F95 or VNDB, including games whose OmniList page still needs details.</small>
        <small v-if="queue">{{ queue.help }}</small>
        <div v-if="reviewing" class="toolbar" role="group" aria-label="Match queues">
          <button v-for="q in queues" :key="q.id" type="button" class="quiet"
            :aria-pressed="queue?.id === q.id" :title="q.help"
            @click="quick = 'queue-' + q.id">{{ q.label }} ({{ counts.get('queue-' + q.id) }})</button>
        </div>
        <small v-if="quick === 'multiple' || quick === 'related'">Open a game to choose a part or folder. You can keep every installation.</small>
        <small v-if="quick === 'choose-primary'">Use Installations to choose the main folder for this entry.</small>
        <small v-if="quick === 'unavailable'">Desktop couldn't find these past installations. Check that the drive is available.</small>
        <small v-if="quick === 'planning'">From My List. Use Filters → Install state to see which games are missing on this PC.</small>
        <small v-if="diagnosticsActive">
          {{ [pageDetail && activeDetail.label, source && sourceLabels[source], lookup && 'F95 · ' + lookupLabels[lookup], vndb && 'VNDB · ' + vndbLabels[vndb]].filter(Boolean).join(' · ') }}
        </small>
      </div>
      <div class="library-header-actions">
      <slot name="account" :results="results" />
      <div class="segmented" aria-label="Library layout">
        <button
          v-for="label in ['sidebar', 'table', 'grid']"
          :key="label"
          :aria-pressed="mode === label"
          @click="mode = label"
        >
          {{ label[0].toUpperCase() + label.slice(1) }}
        </button>
      </div>
      </div>
    </div>
    <F95Account compact />
    <small v-if="db.linking && db.linkSummary" role="status">{{ db.linkSummary }}<template v-if="db.pendingConfirmations"> · {{ db.pendingConfirmations }} F95 matches awaiting verification</template></small>
    <div v-if="db.linkHint" class="connection-note" role="status"><span>{{ db.linkHint }}</span></div>
    <div class="toolbar">
      <input
        v-model="search"
        type="search"
        placeholder="Search titles, parts, folders or launchers"
        aria-label="Search titles and aliases"
      />
      <select v-model="quick" aria-label="Quick view">
        <option v-for="view in choices" :key="view.id" :value="view.id" :disabled="view.disabled">
          {{ view.label }} ({{ view.disabled ? 'unknown' : counts.get(view.id)?.toLocaleString() }})
        </option>
      </select>
      <select v-model="sort" aria-label="Sort games">
        <option v-for="(label, key) in labels" :key="key" :value="key">
          {{ label }}
        </option>
      </select>
      <button
        @click="descending = !descending"
        :aria-label="descending ? 'Sort ascending' : 'Sort descending'"
      >
        {{ descending ? "↓" : "↑" }}
      </button>
      <details class="filter">
        <summary>Filters</summary>
        <div class="popout">
          <label
            >Install state
            <select v-model="state">
              <option value="">All games</option>
              <option value="installed">Installed</option>
              <option value="uninstalled">Not installed</option>
              <option value="unavailable">Unavailable on disk</option>
              <option value="update">Local update</option>
            </select></label
          >
          <label
            >Local issue
            <select v-model="reviewReason">
              <option value="">Any reason</option>
              <option v-for="r in reasons" :key="r">{{ r }}</option>
            </select></label
          >
          <label>My List status
            <select v-model="status" aria-label="My List status">
              <option value="">Any status</option>
              <option value="planning">Plan to Play</option>
              <option value="playing">Playing</option>
              <option value="completed">Completed</option>
              <option value="caught-up">Caught up</option>
              <option value="on-hold">On hold</option>
              <option value="dropped">Dropped</option>
            </select>
          </label>
          <label>Minimum rating
            <select v-model="ratingMin"><option value="">Any</option>
              <option v-for="n in 11" :key="n" :value="String(n-1)">{{ n-1 }}/10</option>
            </select>
          </label>
          <label>Maximum rating
            <select v-model="ratingMax"><option value="">Any</option>
              <option v-for="n in 11" :key="n" :value="String(n-1)">{{ n-1 }}/10</option>
            </select>
          </label>
          <label
            >Category
            <select v-model="category">
              <option value="">Any category</option>
              <option v-for="r in categories" :key="r">{{ r }}</option>
            </select></label
          >
          <label
            >Collection
            <select v-model="collection">
              <option value="">Any collection</option>
              <option v-for="r in collections" :key="r">{{ r }}</option>
            </select></label
          >
          <label
            >Development
            <select v-model="development">
              <option value="">Any status</option>
              <option v-for="r in statuses" :key="r">{{ r }}</option>
            </select></label
          >
          <label
            >Version
            <select v-model="version">
              <option value="">Any version</option>
              <option value="known">Known</option>
              <option value="unknown">Unknown</option>
            </select></label
          >
          <label
            >Engine
            <select v-model="engine">
              <option value="">Any engine</option>
              <option v-for="detected in engines" :key="detected" :value="detected">{{ detected === "Ren'Py" ? "Ren’Py" : detected }}</option>
              <option v-if="unknownEngine" value="unknown">Unknown engine</option>
            </select></label
          >
          <label
            >Play history
            <select v-model="played">
              <option value="">Any history</option>
              <option value="played">Observed launch</option>
              <option value="never">Never observed</option>
            </select></label
          >
          <label
            >Include tags
            <select
              v-model="include"
              multiple
              :size="Math.min(tags.length + 1, 5)"
            >
              <option v-for="t in tags" :key="t">{{ t }}</option>
            </select></label
          >
          <label
            >Exclude tags
            <select
              v-model="exclude"
              multiple
              :size="Math.min(tags.length + 1, 5)"
            >
              <option v-for="t in tags" :key="t">{{ t }}</option>
            </select></label
          >
        </div>
      </details>
      <button :aria-expanded="diagnostics" aria-controls="page-diagnostics" @click="diagnostics = !diagnostics">Diagnostics{{ diagnosticsActive ? ' •' : '' }}</button>
      <button v-if="quick || constrained" @click="clearFilters">Clear filters</button>
      <details v-if="mode === 'table'" class="filter">
        <summary>Columns</summary>
        <div class="popout column-list">
          <label v-for="field in fields" :key="field"
            ><input type="checkbox" v-model="columns" :value="field" />{{
              field
            }}</label
          >
        </div>
      </details>
    </div>
    <div v-if="diagnostics" id="page-diagnostics" class="page-diagnostics">
      <template v-if="canShowAccount">
        <label>Page details
          <select v-model="pageDetail" aria-label="Page details">
            <option v-for="item in detailsAvailable" :key="item.id" :value="item.id" :disabled="db.syncFailed && item.id === 'unbound'">
              {{ item.label }} ({{ db.syncFailed && item.id === 'unbound' ? 'unknown' : item.count.toLocaleString() }})
            </option>
          </select>
        </label>
        <label>Page sources
          <select v-model="source" aria-label="Page sources">
            <option v-for="item in sourcesAvailable" :key="item.id" :value="item.id" :disabled="db.syncFailed && item.id === 'unlinked'">
              {{ item.label }} ({{ db.syncFailed && item.id === 'unlinked' ? 'unknown' : item.count.toLocaleString() }})
            </option>
          </select>
        </label>
        <label>F95 lookup
          <select v-model="lookup" aria-label="F95 lookup">
            <option v-for="item in lookupsAvailable" :key="item.id" :value="item.id">{{ item.label }} ({{ item.count.toLocaleString() }})</option>
          </select>
        </label>
        <label>VNDB lookup
          <select v-model="vndb" aria-label="VNDB lookup">
            <option v-for="item in vndbAvailable" :key="item.id" :value="item.id">{{ item.label }} ({{ item.count.toLocaleString() }})</option>
          </select>
        </label>
        <small>
          {{ results.length.toLocaleString() }} {{ results.length === 1 ? 'entry' : 'entries' }}
          <template v-if="!expanded && shown.length !== results.length"> in {{ shown.length.toLocaleString() }} {{ shown.length === 1 ? 'game' : 'games' }}</template>
          · {{ summary.complete }} pages with required details · {{ summary.incomplete }} need details
          · F95 {{ summary.f95 }} · VNDB {{ summary.vndb }}
          <template v-if="!db.syncFailed"> · {{ summary.unbound }} outside My List ({{ summary.unboundInstalled }} installed)</template>.
          A page can use both sources. Diagnostics count and filter each entry separately, including parts of a series.
        </small>
      </template>
      <span v-else>No saved page sources for this account yet. Refresh to load them.</span>
      <button v-if="diagnosticsActive" @click="pageDetail = source = lookup = vndb = ''">Reset diagnostics</button>
    </div>
    <div class="selection">
      <button @click="selectMatches" :disabled="!results.length || grouped.stacks.size > 0"
        :title="grouped.stacks.size ? 'Show each release before selecting entries' : undefined">
        Select results</button
      ><button @click="selected = new Set()" :disabled="!selectedResults.length">
        Clear</button
      ><span>{{ selectedResults.length }} selected</span>
      <slot name="bulk" :selected="selectedResults" />
      <button v-if="!diagnosticsActive && (grouped.stacks.size || showEach)" class="quiet" @click="showEach = !showEach" :aria-pressed="showEach">
        {{ showEach ? 'Group related releases' : 'Show each release' }}
      </button>
      <small v-if="grouped.stacks.size">{{ results.length }} entries · Related releases grouped</small>
      <small v-else-if="diagnosticsActive">Showing individual entries for source checks</small>
      <span v-if="openedTitle && !results.some(m => m.id === openedTitle)">Open details are outside this view.</span>
    </div>
    <slot name="setup" />
    <div
      class="table-head"
      v-if="mode === 'table'"
      :style="{ '--columns': columns.length }"
    >
      <span></span><span>Title</span
      ><span v-for="name in columns" :key="name">{{ name }}</span>
    </div>
    <div
      class="virtual-list"
      ref="viewport"
      @scroll="top = viewport?.scrollTop || 0"
      :class="{ 'sidebar-list': mode === 'sidebar' }"
    >
      <p v-if="current.disabled" class="empty">Refresh the account library to check account bindings.</p>
      <p v-else-if="!results.length" class="empty">
        No games match this view.
        <template v-if="constrained">Clear filters to remove the search and other restrictions.</template>
        <template v-else-if="quick">Choose All games to return to the full list.</template>
      </p>
      <div
        :style="{
          height: Math.ceil(shown.length / perRow) * rowHeight + 'px',
          position: 'relative',
        }"
      >
        <div
          :class="mode === 'grid' ? 'grid-rows' : 'row-stack'"
          :style="{
            transform: 'translateY(' + start * rowHeight + 'px)',
            '--grid-columns': gridColumns,
            '--columns': columns.length,
          }"
        >
          <div
            v-for="m in visible"
            :key="m.id"
            class="game-row"
            :class="'layout-' + mode"
            :style="{ height: rowHeight + 'px' }"
            @contextmenu="stackSize(m)>1 ? $event.preventDefault() : showMenu($event, m)"
          >
            <input
              type="checkbox"
              :aria-label="'Select ' + stackTitle(m)"
              :disabled="stackSize(m)>1" :title="stackSize(m)>1 ? 'Show each release to select one' : undefined"
              :checked="selected.has(m.id)"
              @change="toggle(m.id)"
            />
            <button class="game-title" :aria-haspopup="stackSize(m)>1 ? undefined : 'menu'" :aria-current="isOpen(m) ? 'true' : undefined" @keydown="menuKey($event, m)" @click="selectGame(m)">
              <Cover v-if="mode === 'grid'" :game="m" :siblings="grouped.stacks.get(m.id)" landscape />
              <span v-if="mode === 'grid' && partInfo.has(m.id)" class="chip copy-badge">{{ partInfo.get(m.id)?.copies }} copies</span>
              <strong
                :title="[stackTitle(m),m.displayTitle ? m.title : '',m.identity?.titleSource === 'suggestion' ? 'Suggested F95 title' : ''].filter(Boolean).join(' · ')"
                >{{ stackTitle(m) }}</strong
              ><small v-if="reviewing" class="review-reasons"
                :title="matches.get(m.id)?.reason">{{ queueReason(matches.get(m.id)) }}</small>
              <small v-else-if="partInfo.has(m.id) && (stackSize(m)>1 || partInfo.get(m.id)!.parts>1)" class="listing-copy-count">
                {{ partInfo.get(m.id)!.parts>1 ? partInfo.get(m.id)!.parts+' parts' : 'One game' }} · {{ partInfo.get(m.id)?.copies }} copies
              </small>
              <small v-else-if="m.identity?.titleSource === 'suggestion'" class="listing-copy-count">F95 suggestion · {{ m.version || m.title }}</small>
              <small v-else-if="quick === 'unresolved' || reviewReason" class="review-reasons" :title="m.review.join(' · ')">{{ m.review.join(" · ") }}</small>
              <small v-else-if="updateVersions.has(m.id)" class="listing-update"
                :title="updateVersions.get(m.id)?.label" :aria-label="updateVersions.get(m.id)?.label">
                {{ updateVersions.get(m.id)?.from }}
                <span aria-hidden="true">→</span>
                <b>{{ updateVersions.get(m.id)?.to }}</b>
                <span v-if="mode !== 'grid' && copies(m) > 1" class="listing-copy-count"> · {{ copies(m) }} copies</span>
              </small><small v-else-if="mode !== 'table'"
                ><span v-if="mode !== 'grid' && copies(m) > 1" class="listing-copy-count">{{ copies(m) }} copies · </span>{{ cp(m, "State") }}{{ copies(m) > 1 && !m.primaryChosen ? " · Choose primary" : m.installed ? " · " + (m.version || "Unknown version") : "" }}</small
              ><small v-else-if="copies(m) > 1">{{ copies(m) }} copies</small
              >
            </button>
            <span
              v-if="mode === 'table'"
              v-for="name in columns"
              :key="name"
              :title="cp(m, name)"
              >{{ cp(m, name) }}</span
            >
          </div>
        </div>
      </div>
    </div>
    <Teleport to="body">
      <div v-if="menu" class="item-menu-layer" @pointerdown.self="closeMenu(false)">
        <div ref="menuPanel" class="item-menu" role="menu" :aria-label="'Actions for ' + menu.media.title" @keydown="navigateMenu">
          <button role="menuitem" tabindex="-1" @click="openAction()">Open details</button>
          <button v-if="menuEntry" role="menuitem" tabindex="-1" @click="emit('match', menu.media); closeMenu(false)">Review F95 match</button>
          <button v-if="linkedToF95(menu.media)" role="menuitem" tabindex="-1" @click="openThread(menu.media)">Open F95 thread</button>
          <button v-if="menuEntry" role="menuitem" tabindex="-1" @click="openAction('version')">Edit installed version</button>
          <button role="menuitem" tabindex="-1" @click="openAction('category')">Edit categorization</button>
          <button v-if="menuEntry" role="menuitem" tabindex="-1" @click="reveal(false)">Reveal installation folder</button>
          <button v-if="menuEntry || menu.media.savesFound" role="menuitem" tabindex="-1" @click="openAction('saves')">Open save locations</button>
          <button v-if="canRevealSaves" role="menuitem" tabindex="-1" @click="reveal(true)">Reveal main save folder</button>
        </div>
      </div>
    </Teleport>
  </section>
</template>
