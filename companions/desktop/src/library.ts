import { defineStore } from "pinia";
import { shallowRef } from "vue";
import { invoke } from "@tauri-apps/api/core";
import type { LinkView } from "./linkGames";

export type LibraryAction = "version" | "category" | "saves" | "installations";
type InventoryReceipt = { count: number; complete: boolean; capturedAt: string };
const syncTimeout = "OmniList sync timed out. Refresh to continue from the last saved page.";
function accountError(error: unknown) {
  const text = String(error);
  return text.includes("OmniList sync page timed out") ||
    (text.includes("/api/companion/v1/sync?") && /timed out/i.test(text)) ? syncTimeout : text;
}
type InitialLinks = {
  changedMedia?: string[];
  installed: number; linked: number; search: boolean; retryAt: number;
  searches: number; confirmations: number; confirmationAt: number; confirmationQueue: [string, string][];
  inventory: InventoryReceipt | null;
  picks: { media: string; approval: string }[];
  pages: string[]; needsDetails: number;
};
type DiscoveryState = { enabled: boolean; job: {
  active: boolean; state: string; failure?: string; completed: number; retryAt: number; more: boolean; viaBrowser?: boolean | null;
} | null };

type F95Connection = {
  ownerId: string;
  revision: number;
  memberId: string | null;
  checkedAt?: string | null;
};
export const f95ConnectionErrors: Record<string, string> = {
  link_required: "Set up F95 in Settings to look up missing games by title.",
  connection_changed: "The F95 account changed or could not be checked. Refresh your account.",
  browser_unavailable: "OmniList Browser stopped responding. Check your F95 sign-in to continue.",
  member_mismatch: "A different F95 member is signed in. Switch to your saved member before continuing.",
  member_unavailable: "F95 loaded, but Desktop could not verify the signed-in member. Try again.",
  connection_timeout: "The account check timed out. Try again.",
  link_cancelled: "F95 setup cancelled.",
  login_required: "F95 needs you to sign in to search for the remaining games.",
  signin_pending: "F95 sign-in timed out. Try again when you’re ready.",
  signin_window_closed: "F95 sign-in was closed.",
  site_challenge: "F95 needs you to complete a site check.",
  site_navigation_failed: "Could not reach the F95 account page. Check your connection and retry.",
  request_interrupted: "The F95 request was interrupted. Try again.",
  access_denied: "F95 declined the request. Try again later.",
  rate_limited: "F95 asked Desktop to wait. Searches will pause until the cooldown ends.",
  view_unavailable: "Desktop could not open the F95 sign-in window. Restart Desktop and try again.",
};
const signInIssues = new Set(["browser_unavailable", "member_mismatch", "login_required", "site_challenge", "signin_pending", "signin_window_closed", "link_cancelled"]);
const f95SkipKey = (owner: string) => "f95-setup-later:" + owner;

export const f95Reasons: Record<string, string> = {
  file_title_match: "Suggested from a package title. Confirm the work before linking.",
  filename_match: "Suggested from the launcher or folder name. Confirmation is pending.",
  bundled_thread: "The installed package contains this F95 thread URL",
  confirmed_thread: "Confirmed for this installation",
  forum_suggestions: "Forum titles need review. Open a thread to confirm it is a game listing.",
  similar_titles: "Similar titles found. Check the developer and edition.",
  no_title_candidate: "No result passed the title and edition checks",
  missing_file_title: "Package files and fallback labels did not provide a usable search title",
  conflicting_file_titles: "Package files declare different game titles",
  conflicting_bundled_threads: "The package points to multiple F95 threads",
  competing_threads: "Several F95 threads fit the title evidence",
  conflicting_tie_evidence: "Title, creator or edition clues point to different threads",
  different_named_part: "The returned threads name a different part or edition",
  scan_required: "Scan the installation to read file identity evidence",
  not_searched: "This installation is waiting for a lookup",
  changed_since_lookup: "The installation's identity changed since the last lookup",
  search_limited: "A query hit the search page limit. The available results could not establish a unique match.",
  lookup_incomplete: "The provider lookup ended before it could finish",
  recorded_link: "F95 link already recorded in this library",
  conflicting_recorded_links: "This library already has multiple F95 links for the work",
};

export interface Entry {
  partView?: { family: string | null; label: string | null; preferred: boolean; role?: "independent" | "update" | "duplicate" };
  launchIdentity?: string;
  packageCreator?: string;
  packageTitleDeclared?: boolean;
  summary?: boolean;
  observing?: boolean;
  canRevealSave?: boolean;
  f95Reason?: string;
  f95Choices?: string[];
  folderGrade?: string | null;
  importEvidence?: { category: string; grade: string; source: string } | null;
  f95Work?: { id: string; title: string; creator: string; tags?: string[] } | null;
  f95Reference?: { id: string; title: string; creator: string };
  f95Candidates?: { id: string; title: string; creator: string; byId?: boolean; listedVersion?: string; clues?: string[] }[];
  f95Limited?: boolean;
  f95SameTitle?: boolean;
  f95ReviewHit?: { id: string; title: string; creator: string };

  id: string;
  media: string;
  embeddedIn: string | null;
  canUnlink: boolean;
  title: string;
  detectedTitle: string;
  path: string;
  root: string | null;
  version: string | null;
  available: boolean;
  storageUnavailable?: boolean;
  launcher: string | null;
  saves: string[];
  details: {
    fileIdentity?: { creator?: string | null; title?: string | null; source?: string | null } | null;
    engine?: string;
    playCandidate?: string | null;
    primarySave?: string | null;
    namespaceSource?: string | null;
    locations: { path: string; provenance: string; persistent: boolean; slots?: number; state?: string }[];
    coverage: string;
    launchers: string[];
    launcherChosen?: boolean;
    saveSuggestions?: string[];
    versionSource?: string;
    versionConfidence?: "verified" | "probable" | "unresolved" | "manual";
    fingerprint?: string | null;
    titleSource?: string;
    catalogTitleHint?: string;
    versionEvidence?: { version: string; source: string; confidence: string }[];
  };
  manual: string[];
  sessions: {
    id: string;
    started: string;
    state: string;
    seconds: number | null;
    backup: string | null;
  }[];
  operations: {
    id: string;
    kind: string;
    status: string;
    original: string;
    destination: string | null;
    container: string;
  }[];
  postBackup: boolean;
  versions: string[];
  launches: string[];
  candidates: {
    media: string;
    title: string;
    confidence: number;
    reason: string;
  }[];
  snapshots: {
    id: string;
    created: string;
    coverage: string | null;
    fileCount: number;
    preoperation?: number;
    pinned?: number | null;
  }[];
}
export interface Rating {
  average: number | null;
  count: number;
  scale: number;
  source: string;
}
export interface Source {
  source: string;
  externalId: string;
  stale: boolean;
  metadata: {
    currentVersion?: string;
    status?: string;
    releaseDate?: string;
    rating?: Rating;
    title?: string;
    aliases?: string[];
    tags?: string[];
  };
}
export interface Metadata {
  id: string;
  title: { userPreferred: string };
  description?: string;
  coverImage?: { large: string };
  sources: Source[];
  communityRating?: Rating;
}
export interface WorkIdentity {
  state: "none" | "confirmed" | "suggestion" | "conflict" | "page";
  confirmed: boolean;
  local: boolean;
  id?: string;
  creator?: string;
  title?: string;
  listedVersion?: string;
  metadataFrom?: string[];
  release?: { version: string; stale: boolean; checkedAt: string };
  titleSource: "user" | "catalog" | "page" | "f95" | "pending" | "local" | "suggestion";
  titleOwner?: string;
  aliasSupported?: boolean;
  grouped?: boolean;
  separated?: boolean;
}
export interface Media {
  identity?: WorkIdentity;
  storedTitle?: string;
  displayTitle?: string;
  hasHistory?: boolean;
  localMediaIds?: string[];
  primaryChosen?: boolean;
  primaryMissing?: boolean;
  localDraft?: { creator: string; description: string };
  engine?: string;
  accountTracked?: boolean;
  accountEntity?: string;
  accountTracking?: string;
  accountPrivatePage?: boolean;
  accountNeedsDetails?: boolean;
  accountProviders?: string[];
  accountThreads?: string[];
  accountRevision?: number;
  pendingEdits?: {
    key: string;
    patch: { rating?: number; status?: string; lastPlayedVersion?: { value: string }; following?: boolean };
    history: boolean;
    revision: number;
    nextAt: number;
    attempts: number;
    state: "pending" | "waiting" | "conflict";
  }[];
  accountStatus?: string | null;
  accountPersonalState?: string;
  accountFollowing?: boolean;
  localRating?: number | null;
  accountRating?: number | null;
  accountProgress?: number | null;
  savesFound?: boolean;
  savePlayed?: boolean;
  statusChosen?: boolean;
  vndbLookup?: "queued" | "waiting" | "review" | "no-match" | "incomplete" | "skipped" | null;
  f95Lookup?: "pending" | "known" | "review" | "interrupted" | "no-title" | "no-match";
  personalState: string;
  companionLinked: boolean;
  syncedCollections: string[];
  playedVersion: string | null;
  localPlayedVersion?: string | null;
  accountPlayedVersion?: string | null;
  accountInstalledVersion?: string | null;
  lastInstalledVersion: string | null;
  trustedInstalledVersion?: boolean;
  installState: string;
  followed: boolean;
  releaseState: string;
  releaseReminder?: { version: string; resumeAt: number | null };
  updateEvidence?: {
    ready: { installation: string; version: string } | null;
    publishedVersion: string | null;
    comparisonReason: string | null;
    distinctInstallments: boolean;
    newContentSincePlayed?: boolean | null;
    newerThanInstalled?: boolean | null;
  };
  importedSources: { provider: string; id: string }[];
  historicalSnapshots: Entry["snapshots"];
  historical: {
    path: string;
    namespace: string;
    evidence: { persistent: boolean; versions: { version: string }[] };
  }[];
  id: string;
  title: string;
  active: string;
  version: string | null;
  newest: string | null;
  update: string | null;
  installed: boolean;
  installations: string[];
  embedded: string[];
  review: string[];
  seconds: number;
  lastPlayed: string | null;
  rating: number | null;
  aliases: string[];
  details: {
    aliases: string[];
    tags: string[];
    collection: string;
    category: string;
  } | null;
  artwork: boolean;
  artworkMedia?: string;
  catalog: {
    origin: string;
    entity: string;
    metadata: Metadata;
    refreshed: string;
  } | null;
  providers: { provider: string; id: string }[];
  published: { source: string; version: string; stale: boolean }[];
}
export interface Directory {
  path: string;
  name: string;
  role: string;
  state: string;
  scanned: string | null;
  volume?: string;
  available?: boolean;
  moveDestination?: boolean;
  freeOnVolume?: number | null;
  installed?: number;
  pending?: number;
  quarantineBytes?: number;
  measurement?: {
    bytes: number;
    retainedBytes: number;
    partial: boolean;
    measured: string;
  } | null;
}
interface Library {
  roots: string[];
  entries: Entry[];
  media: Media[];
  directories: Directory[];
  interestCoverage?: { complete: boolean; cached: number } | null;
}
export const displayPath = (path: string) =>
  path.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
export const lastPart = (path: string) =>
  displayPath(path).split(/[\\/]/).filter(Boolean).at(-1) || displayPath(path);
export const titleSearchKey = (title: string) =>
  title.normalize("NFKD").toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
export const values = (raw: string) => [
  ...new Set(
    raw
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean),
  ),
];
export const deferredRelease = (game: Media) =>
  game.releaseState === "newer" && game.releaseReminder?.version === game.updateEvidence?.publishedVersion
    ? game.releaseReminder : undefined;
export const tagsFor = (game: Media) => [...new Set([
  ...(game.details?.tags || []),
  ...(game.catalog?.metadata.sources || []).flatMap(source => source.metadata.tags || []),
])];
export function threadFor(game: Media, copies?: Set<string>) {
  if (game.identity) {
    if (!game.identity.confirmed || game.identity.state === "conflict") return undefined;
    if (game.identity.id && /^[1-9]\d{0,14}$/.test(game.identity.id)) return game.identity.id;
  }
  const recorded = game.providers.filter(p => p.provider.toLowerCase() === "f95").map(p => p.id);
  const ids = new Set([...recorded, ...game.accountThreads || [], ...copies || []]);
  const id = ids.size === 1 ? ids.values().next().value : undefined;
  return id && /^[1-9]\d{0,14}$/.test(id) ? id : undefined;
}
export const published = (media: Media) =>
  media.published?.length
    ? media.published
    : media.catalog?.metadata.sources
        .filter((s) => s.metadata.currentVersion)
        .map((s) => ({
          source: s.source,
          version: s.metadata.currentVersion!,
          stale: s.stale,
        })) || [];
let sessionGeneration = "";
let backgroundEpoch = 0;
const deliveries = new Map<string, Promise<void>>();
const retryDeliveries = new Map<string, {count:number; due:number}>();
// Resolve duplicate reads once per signed-in generation. A stale completion
// can never mutate the next account's store or retire its pending requests.
const reads = new Map<string, Promise<Library>>();
function readView(op: string, fields: Record<string, unknown> = {}, fresh = false): Promise<Library> {
  const key = JSON.stringify([sessionGeneration, op, fields]);
  const inflight = reads.get(key);
  if (inflight && !fresh) return inflight;
  const pending = action<Library>(op, fields).finally(() => {
    if (reads.get(key) === pending) reads.delete(key);
  });
  reads.set(key, pending);
  return pending;
}
function members(row: Media) { return row.localMediaIds || [row.id]; }
// Replace only the affected media families, retaining unchanged object identities,
// installed copies and selection keys. Include siblings of regrouped cards.
function patchRows(view: Library, data: Library, keys: string[]) {
  const touched = new Set(keys);
  for (const row of data.media) for (const id of members(row)) touched.add(id);
  const replace = <T extends {id: string}>(old: T[], changed: T[], changedRow: (row: T) => boolean) => {
    const next = new Map(changed.map(row => [row.id, row]));
    const rows: T[] = [];
    for (const row of old) {
      const update = next.get(row.id);
      if (update) { rows.push(update); next.delete(row.id); }
      else if (!changedRow(row)) rows.push(row);
    }
    return rows.concat([...next.values()]);
  };
  view.media = replace(view.media, data.media, row => members(row).some(id => touched.has(id)));
  view.entries = replace(view.entries, data.entries, entry => touched.has(entry.media));
  if (data.directories) view.directories = data.directories;
  if (data.roots) view.roots = data.roots;
  view.interestCoverage = data.interestCoverage;
}
let updates = Promise.resolve();
type RefreshBatch = { full: boolean; ids?: Set<string>; done: Promise<void> };
let queued: RefreshBatch | undefined;

export const action = <T>(op: string, fields: Record<string, unknown> = {}) =>
  invoke<T>("library_action", { request: { op, ...fields }, generation: sessionGeneration });
export interface LinkStatus {
  state: "connected" | "disconnected" | "pending" | "expired" | "denied";
  user?: string;
  accountId?: string;
  origin?: string;
  generation?: string;
  retryAfterMs?: number;
  revoked?: boolean;
  cached?: boolean;
  offline?: boolean;
}
export interface WebsiteTarget {
  mode: "personal" | "hosted" | "rehearsal";
  origin: string;
  missing?: string[];
}
export const useLibrary = defineStore("library", {
  state: () => ({
    roots: [] as string[],
    // Reads return immutable snapshots. Full loads and patchRows replace the
    // array, so Vue can observe a commit without proxying every field of
    // every game when filters and related titles traverse the library.
    entries: shallowRef<Entry[]>([]),
    media: shallowRef<Media[]>([]),
    directories: [] as Directory[],
    interestCoverage: null as Library["interestCoverage"],
    busy: false,
    loaded: false,
    openMedia: "",
    startupPending: false,
    updatePending: false,
    needsAllDetails: false,
    backgroundReady: false,
    indexing: false,
    storageWarnings: {} as Record<string, string>,
    validating: false,
    cached: false,
    validationAt: 0,
    scanning: false,
    account: "",
    accountId: "",
    accountOrigin: "",
    accountGeneration: "",
    target: null as WebsiteTarget | null,
    lastSync: "",
    inventory: null as InventoryReceipt | null,
    nextInventorySync: 0,
    nextLinkCheck: 0,
    rescanOnRetry: false as boolean | "saved",
    linkRetries: 0,
    coverRevision: 0,
    coverUpdates: {} as Record<string, number>,
    coversStarted: false,
    loadingCovers: "",
    coversRequested: false,
    linking: false,
    searchingF95: false,
    pauseRequested: false,
    pendingConfirmations: 0,
    pendingSearches: 0,
    linkSummary: "",
    linkHint: "",
    f95Setup: false,
    needsF95SignIn: false,
    f95: null as F95Connection | null,
    f95Check: 0,
    f95Method: null as boolean | null,
    f95Unavailable: false,
    f95Message: "",
    f95RetryAt: 0,
    pairingF95: false,
    linkRevision: 0,
    syncFailed: false,
    syncing: false,
    message: "",
  }),
  getters: {
    libraryLabel: (state) => state.target?.mode === "personal" ? "This PC" :
      state.target?.mode === "hosted" ? "Hosted" : state.target?.mode === "rehearsal" ? "Rehearsal" : "Website",
    syncLabel: (state) => state.validationAt ? "Offline · using saved library" :
      state.syncing ? "Refreshing…" : state.syncFailed ? "Refresh incomplete" :
      state.lastSync ? "Synced " + state.lastSync : "Not yet synced",
  },
  actions: {
    async checkWebsite(check = true) {
      const next = await action<WebsiteTarget>("desktop_target", { check });
      this.target = next;
      return next;
    },
    setAccount(status: LinkStatus) {
      if (sessionGeneration !== (status.generation || "")) {
        reads.clear();
        deliveries.clear();
        retryDeliveries.clear();
        queued = undefined;
        updates = Promise.resolve();
        this.openMedia = "";
        this.busy = this.loaded = this.needsAllDetails = this.backgroundReady = this.scanning = false;
        this.validationAt = 0;
        this.validating = false;
        this.cached = !!status.cached;
        this.indexing = false;
        this.storageWarnings = {};
        this.startupPending = !!status.generation;
        this.roots = [];
        this.entries = [];
        this.media = [];
        this.directories = [];
        this.interestCoverage = null;
        this.message = "";
        this.syncing = false;
        this.syncFailed = false;
        this.lastSync = "";
        this.inventory = null;
        this.nextInventorySync = 0;
        this.nextLinkCheck = 0;
        this.rescanOnRetry = false;
        this.linkRetries = 0;
        this.coverRevision = 0;
        this.coverUpdates = {};
        this.coversStarted = this.coversRequested = false;
        this.loadingCovers = "";
        this.linking = this.searchingF95 = this.pauseRequested = false;
        this.pendingConfirmations = this.pendingSearches = 0;
        this.linkSummary = this.linkHint = "";
        this.needsF95SignIn = this.f95Setup = false;
        this.f95 = null;
        this.f95Check++;
        this.f95Method = null;
        this.f95RetryAt = 0;
        this.f95Message = "";
        this.pairingF95 = this.f95Unavailable = false;
        this.linkRevision = 0;
      }
      this.account = status.user || "";
      this.accountId = status.accountId || "";
      this.accountOrigin = status.origin || "";
      this.accountGeneration = status.generation || "";
      sessionGeneration = this.accountGeneration;
    },
    async detail(id: string) {
      const generation = sessionGeneration;
      this.openMedia = id;
      const prior = this.media.find(m => m.id === id);
      const data = await readView("library_detail", { media: id });
      if (generation !== sessionGeneration || this.openMedia !== id) return false;
      // A later commit already refreshed this open detail. Never replace it
      // with the older result, including after removal or regrouping.
      const current = this.media.find(m => m.id === id);
      if (current !== prior) return !!current;
      patchRows(this, data, [id]);
      return data.media.some(row => row.id === id);
    },
    async refresh(allDetails?: boolean, changed?: string[]) {
      if (changed && !changed.length) return;
      const generation = sessionGeneration;
      const requested = allDetails ?? this.needsAllDetails;
      if (queued) {
        queued.full ||= requested;
        if (!changed) queued.ids = undefined;
        else for (const id of changed) queued.ids?.add(id);
        return queued.done;
      }
      const batch: RefreshBatch = { full: requested, ids: changed ? new Set(changed) : undefined, done: updates };
      queued = batch;
      const pending = async () => {
        if (queued === batch) queued = undefined;
        if (generation !== sessionGeneration) return;
        const full = batch.full;
        let keys = batch.ids ? [...batch.ids] : undefined;
        if (keys && !full) {
          const affected = new Set(keys);
          for (const row of this.media) {
            const ids = members(row);
            if (ids.some(id => affected.has(id))) ids.forEach(id => affected.add(id));
          }
          keys = [...affected];
        }
        const data = await readView(full ? "library" : "library_summary", keys && !full ? { media: keys } : {});
        if (generation !== sessionGeneration) return;
        // Keep an open detail pane complete across background deltas.
        const included = new Set<string>();
        while (!full && this.openMedia && !included.has(this.openMedia) &&
            data.media.some(row => row.id === this.openMedia)) {
          const selected = this.openMedia;
          const details = await readView("library_detail", { media: selected }, true);
          if (generation !== sessionGeneration) return;
          patchRows(data, details, [selected]);
          included.add(selected);
        }
        if (keys && !full) patchRows(this, data, keys);
        else Object.assign(this, data);
        this.loaded = true;
      };
      // Serialize commit notifications. A write finishing during an older
      // request must start its read after that request has been retired.
      const update = batch.done = updates.then(pending);
      updates = update.catch(() => {});
      return update;
    },
    updatePreparation(paused: boolean) {
      if (this.updatePending === paused) return;
      this.updatePending = paused;
      // Cancel continuations of old jobs even when a failed handoff resumes.
      if (paused) {
        backgroundEpoch++;
        return;
      }
      if (!this.accountGeneration) return;
      // Browse cached data first and resume from saved cursors, never a deep scan.
      if (this.cached && !this.lastSync) this.validationAt = Date.now();
      if (this.pauseRequested || !this.roots.length) this.nextInventorySync = Date.now();
      else {
        this.rescanOnRetry = false;
        this.nextLinkCheck = Math.max(Date.now(), this.f95RetryAt * 1000);
      }
    },
    async deliverQueued(media: string, key: string): Promise<void> {
      const generation = sessionGeneration, epoch = backgroundEpoch;
      if (!generation || this.updatePending || this.validationAt || this.validating) return;
      const active = () => generation === sessionGeneration && epoch === backgroundEpoch && !this.updatePending;
      const slot = generation + "/" + key;
      if (deliveries.has(slot)) return deliveries.get(slot);
      const send = async () => {
        try {
          await action("desktop_pending_write", { media, key, discard: false });
          if (!active()) return;
          retryDeliveries.delete(slot);
          this.message = "Saved to your OmniList account.";
        } catch (failure) {
          if (!active()) return;
          const count = (retryDeliveries.get(slot)?.count ?? 0) + 1;
          retryDeliveries.set(slot, { count, due: Date.now() + 30_000 * (2 ** Math.min(count - 1, 3)) });
          this.message = "Saved on this device. " + accountError(failure);
        } finally {
          if (active()) {
            try {
              // Delivery also reads changes to other games. Refresh those
              // deltas in the same batch as this local receipt.
              const ids = await action<string[]>("library_changes");
              if (active()) await this.refresh(this.needsAllDetails, [...new Set([media, ...ids])]);
            } catch {
              if (active()) this.message += " Refresh the library to see the latest changes.";
            }
          }
        }
      };
      const pending = send().finally(() => { deliveries.delete(slot); });
      deliveries.set(slot, pending);
      return pending;
    },
    resumePendingEdit() {
      if (!this.accountGeneration || this.validationAt || this.validating || this.updatePending ||
          this.syncing || this.busy || this.scanning || deliveries.size) return false;
      const now = Date.now();
      for (const game of this.media) for (const edit of game.pendingEdits || []) {
        const retry = retryDeliveries.get(sessionGeneration + "/" + edit.key);
        if (edit.history || edit.state === "conflict" || edit.attempts >= 4 ||
            edit.nextAt * 1000 > now || (retry && (retry.due > now || retry.count >= 3))) continue;
        // The backend checks the owner, current binding, received revision
        // and idempotency key before any retransmission.
        void this.deliverQueued(game.id, edit.key);
        return true;
      }
      return false;
    },
    async validateSession() {
      const generation = sessionGeneration, epoch = backgroundEpoch;
      if (!generation || this.validating || this.updatePending) return false;
      this.validating = true;
      try {
        const status = await action<LinkStatus>("device_validate");
        if (generation !== sessionGeneration) return false;
        if (status.state !== "connected" || status.generation !== generation ||
            status.origin !== this.accountOrigin || status.accountId !== this.accountId) {
          this.setAccount({ state: "disconnected" });
          return false;
        }
        this.account = status.user || this.account;
        this.validationAt = status.offline ? Date.now() + 30_000 : 0;
        this.syncFailed = !!status.offline;
        return !status.offline;
      } catch {
        if (generation === sessionGeneration && epoch === backgroundEpoch && !this.updatePending) this.setAccount({ state: "disconnected" });
        return false;
      } finally {
        if (generation === sessionGeneration) this.validating = false;
      }
    },
    async refreshCommitted() {
      const generation = sessionGeneration;
      const ids = await action<string[]>("library_changes");
      if (generation === sessionGeneration) await this.refresh(this.needsAllDetails, ids);
    },
    async warmF95Covers() {
      const generation = sessionGeneration, epoch = backgroundEpoch;
      if (!generation || this.updatePending) return;
      if (generation === this.loadingCovers) {
        this.coversRequested = true;
        return;
      }
      this.loadingCovers = generation;
      let changed = false;
      try {
        while (generation === sessionGeneration && epoch === backgroundEpoch && !this.updatePending) {
          this.coversRequested = false;
          const batch = await action<{saved: number; more: boolean; threads: string[]; pages?: string[]}>(
            "desktop_warm_covers", { retry_attachments: !this.coversStarted,
              no_f95_account: !!this.f95 && !this.f95.memberId && !this.f95Unavailable &&
                !this.pairingF95 && !this.shouldOfferF95Setup() });
          if (generation !== sessionGeneration) return;
          this.coversStarted = true;
          if (batch.saved) {
            if (batch.threads.length) changed = true;
            for (const id of batch.pages ?? []) this.coverUpdates[id] = (this.coverUpdates[id] || 0) + 1;
            for (const id of batch.threads) this.coverUpdates[id] = (this.coverUpdates[id] || 0) + 1;
          }
          if (!batch.more && !this.coversRequested) break;
        }
      } catch {
        // Artwork is optional. Existing package and custom images remain usable.
      } finally {
        if (generation === this.loadingCovers) {
          // Local matches without a thread on the card need one final repaint.
          if (changed) this.coverRevision++;
          this.loadingCovers = "";
        }
      }
    },
    async addStorage(path: string | null, legacy: boolean, enroll = false, provisional = false) {
      const generation = sessionGeneration;
      await action("desktop_adopt", { path, legacy, enroll, provisional });
      if (generation === sessionGeneration && legacy) this.nextLinkCheck = Date.now();
      if (generation !== sessionGeneration || !path) return;
      const scan = await action<{cancelled: boolean}>("scan_root", { path });
      if (generation !== sessionGeneration || scan.cancelled) return;
      if (generation === sessionGeneration && enroll) await this.syncAccount(false, true);
      if (generation === sessionGeneration) {
        await this.refresh();
        if (generation === sessionGeneration) void this.linkInstalled(false);
      }
    },
    async refreshF95() {
      const generation = sessionGeneration;
      if (!generation) return false;
      const check = ++this.f95Check;
      try {
        const next = await action<F95Connection>("desktop_f95_connection");
        if (generation !== sessionGeneration || check !== this.f95Check) return false;
        if (this.accountId && this.accountId !== next.ownerId) throw Error();
        if (next.revision !== this.f95?.revision) {
          this.f95Method = null;
          this.f95Message = "";
          this.needsF95SignIn = false;
        }
        this.f95 = next;
        this.f95Unavailable = false;
        return true;
      } catch {
        if (generation === sessionGeneration && check === this.f95Check) {
          this.f95 = null;
          this.f95Unavailable = true;
        }
        return false;
      }
    },
    shouldOfferF95Setup(): boolean {
      const connection = this.f95;
      // A deliberate disconnect is never turned into a sign-in prompt on restart.
      return !!connection && !connection.memberId && connection.revision === 0 &&
        !localStorage.getItem(f95SkipKey(connection.ownerId));
    },
    offerF95Setup() {
      if (!this.shouldOfferF95Setup()) return false;
      this.f95Setup = true;
      return true;
    },
    skipF95() {
      if (!this.f95Setup || this.pairingF95) return;
      if (this.f95) localStorage.setItem(f95SkipKey(this.f95.ownerId), "yes");
      this.f95Setup = false;
      this.needsF95SignIn = false;
      this.f95Message = "";
      // Resume the existing scan through OmniList and VNDB immediately.
      if (this.roots.length) void this.linkInstalled(false);
    },
    f95Problem(problem?: string | null, retryAt = 0) {
      this.f95RetryAt = retryAt;
      this.needsF95SignIn = !!problem && signInIssues.has(problem);
      this.f95Message = problem ? f95ConnectionErrors[problem] || "F95 lookup paused. See Settings for details." : "";
    },
    async retryF95() {
      const generation = sessionGeneration;
      if (!generation || this.busy || this.pairingF95 || this.linking || this.syncing) return;
      if (!await this.refreshF95() || generation !== sessionGeneration || !this.f95) return;
      if (this.f95.memberId) {
        this.f95Setup = false;
        this.f95Problem();
        await this.linkInstalled(false);
      } else if (!this.f95Setup) this.offerF95Setup();
    },
    async connectF95() {
      const generation = sessionGeneration;
      const connection = this.f95;
      if (!connection || !generation || this.busy || this.linking || this.syncing || this.pairingF95) return;
      this.pairingF95 = true;
      this.f95Message = "";
      try {
        await invoke("f95_start", { generation, scan:false, retry:false, automatic:true,
          interactive:true, setupRevision:connection.revision });
        if (generation !== sessionGeneration) return;
        const { job } = await invoke<DiscoveryState>("f95_status", { generation });
        if (generation !== sessionGeneration || !await this.refreshF95()) return;
        if (job?.failure || job?.state !== "finished" || !this.f95?.memberId) {
          this.f95Problem(job?.failure || "link_cancelled", job?.retryAt);
          return;
        }
        this.f95Setup = false;
        this.f95Method = job.viaBrowser ?? null;
        this.f95Problem();
      } catch (error) {
        if (generation === sessionGeneration) this.f95Message = String(error);
        return;
      } finally {
        if (generation === sessionGeneration) this.pairingF95 = false;
      }
      if (generation === sessionGeneration) await this.linkInstalled(false);
    },
    async pauseF95() {
      const generation = sessionGeneration;
      if (!generation) return;
      if (this.linking && (this.searchingF95 || this.pendingConfirmations)) {
        this.pauseRequested = true;
        this.nextLinkCheck = 0;
        this.linkHint = "Game linking paused. Resume when ready.";
      }
      if (!this.searchingF95 && !this.pairingF95) return;
      try { await invoke("f95_stop", { generation }); }
      catch (error) { if (generation === sessionGeneration) this.linkHint = String(error); }
    },
    async linkInstalled(scan: boolean | "saved" = true, discover = true, retry = false, onboarding = false) {
      const generation = sessionGeneration;
      const epoch = backgroundEpoch;
      const active = () => generation === sessionGeneration && epoch === backgroundEpoch && !this.updatePending;
      if (!generation || this.updatePending) return;
      if (this.linking && !scan) return;
      if (this.linking || this.syncing || this.pairingF95) {
        this.nextLinkCheck = Date.now() + 3000;
        this.rescanOnRetry = scan;
        return;
      }
      this.linking = true;
      this.pauseRequested = false;
      this.nextLinkCheck = 0;
      // Cached URLs are already usable when the profile opens. A slow scan,
      // account timeout or paused forum search must not gate these downloads.
      if (!this.coversStarted) void this.warmF95Covers();
      if (!retry) this.linkRetries = 0;
      this.linkHint = "";
      let added = 0, retryAfter = 0, checkpoint = false, ownsSync = false;
      let pendingScan = scan === "saved" ? false : scan;
      const folders = async () => {
        this.linkSummary = "Scanning game folders…";
        this.scanning = true;
        const result = await action<{ cancelled: boolean; warnings: string[]; changed?: boolean | number }>("scan")
          .finally(() => { if (active()) this.scanning = false; });
        if (!active()) return null;
        if (result.cancelled) {
          this.pauseRequested = true;
          this.linkSummary = "Folder check cancelled. Linking paused.";
          return null;
        }
        if (result.warnings.length) this.linkHint = "Some folders need attention. Check Storage.";
        return result;
      };
      const schedule = (time: number) => {
        if (active() && !this.pauseRequested && (time > 0 || this.linkRetries < 3)) {
          // A network retry resumes the saved plan. Do not repeat completed disk work.
          this.rescanOnRetry = time ? false : pendingScan;
          this.nextLinkCheck = time ? Math.max(time + 1000, Date.now() + 3000) : Date.now() + 120_000;
          if (!time) this.linkRetries++;
        }
      };
      try {
        if (discover) await this.refreshF95();
        if (!active()) return;
        if (!this.roots.length) {
          this.linkSummary = "Choose a game folder to link installations.";
          await this.syncAccount(false);
          if (active() && onboarding) this.offerF95Setup();
          return;
        }
        ownsSync = this.syncing = true;
        if (scan === true) {
          if (!await folders()) return;
          pendingScan = false;
          await this.refresh();
          if (!active()) return;
        }
        for (;;) {
          if (!active() || this.pauseRequested) return;
          if (checkpoint && (this.syncing || this.busy)) {
            this.nextLinkCheck = Date.now() + 3000;
            this.rescanOnRetry = false;
            return;
          }
          ownsSync = this.syncing = true;
          this.linkSummary = "Syncing OmniList and checking unresolved matches…";
          const plan = await action<InitialLinks>("desktop_link_initial");
          if (!active()) return;
          this.inventory = plan.inventory ?? null;
          this.nextInventorySync = Date.now() + 120_000;
          this.syncSucceeded();
          this.pendingConfirmations = plan.confirmations || 0;
          this.pendingSearches = plan.searches || 0;
          retryAfter = Math.max(retryAfter > Date.now() / 1000 ? retryAfter : 0, plan.retryAt);
          let linked = plan.linked, details = plan.needsDetails;
          const pending = new Set(plan.pages);
          for (let i = 0; i < plan.picks.length; i += 25) {
            this.linkSummary = "Linking games · " + linked + " of " + plan.installed + " linked";
            const receipt = await action<LinkView>("desktop_link_apply", { picks: plan.picks.slice(i, i + 25) });
            if (!active()) return;
            const confirmed = receipt.rows.filter(row => row.linked && pending.delete(row.media)).length;
            added += confirmed;
            if (confirmed) this.linkRetries = 0;
            linked += confirmed;
            retryAfter = Math.max(retryAfter, receipt.retryAt ?? 0, ...receipt.rows.map(row => row.retryAt ?? 0));
            if ((receipt.retryAt ?? 0) * 1000 > Date.now()) break;
          }
          const pages = [...pending];
          for (let i = 0; i < pages.length; i += 25) {
            this.linkSummary = "Checking game pages · " + linked + " of " + plan.installed + " linked";
            const result = await action<{ linked: number; incomplete: number; corrected: number; promoted: number; held: number; retryAt: number }>(
              "desktop_link_pages", { media: pages.slice(i, i + 25),
                await_f95: !!this.f95?.memberId || this.f95Unavailable || this.f95Setup ||
                  (onboarding && plan.search && this.shouldOfferF95Setup()) });
            if (!active()) return;
            linked += result.linked;
            added += result.linked;
            if (result.linked || result.promoted) this.linkRetries = 0;
            details += result.incomplete - result.promoted;
            retryAfter = Math.max(retryAfter, result.retryAt);
            if (result.held) this.linkHint ||= "Some games need review. Open Library tools → Review matches in results.";
          }
          await this.refresh(this.needsAllDetails, plan.changedMedia && [
            ...new Set([...plan.changedMedia, ...pages, ...plan.picks.map(pick => pick.media)]),
          ]);
          if (!active()) return;
          this.linkRevision++;
          void this.warmF95Covers();
          const identified = linked - details;
          this.linkSummary = linked + " of " + plan.installed + (plan.installed === 1 ? " installed game linked" : " installed games linked") +
            (added ? " · " + added + " new" : "") + " · " + identified + (identified === 1 ? " identified page" : " identified pages") +
            " · " + details + (details === 1 ? " page needs details" : " pages need details") +
            (linked < plan.installed ? " · " + (plan.installed - linked) + " left" : "");
          ownsSync = this.syncing = false;
          const missing = this.media.some(m => m.installed && (!m.accountTracked || m.accountNeedsDetails));
          if (!missing && this.needsF95SignIn) this.f95Problem();
          if (onboarding && plan.search && missing && this.offerF95Setup()) return;
          onboarding = false;
          // Verify known IDs while the worker searches the next set of games.
          // A completed batch is read back before starting the next one. No
          // database or account locks are held across the provider's wait.
          const verify = async (finished: Promise<void> | null) => {
            let advanced = false, until = plan.confirmationAt;
            const queue = plan.confirmationQueue;
            for (let step = 0; step < (finished ? 25 : 12) && queue.length; step++) {
              const ms = Math.max(0, until * 1000 - Date.now());
              if (ms > 6000 || !active() || this.pauseRequested) break;
              const ready = new Promise<boolean>(resolve => setTimeout(() => resolve(true), ms));
              if (!(await (finished ? Promise.race([ready, finished.then(() => false)]) : ready))) break;
              if (!active() || this.pauseRequested || this.busy || this.syncing) break;
              const [thread, snapshot] = queue[0];
              const part = await action<{retryAt:number; repeat:boolean; confirmed:number}>(
                "desktop_link_confirm", { thread, snapshot });
              if (!active()) break;
              if (!part.repeat) {
                queue.shift();
                advanced = true;
              }
              this.pendingConfirmations = queue.length;
              until = part.retryAt;
              if (queue.length) retryAfter = Math.max(retryAfter, until);
              if (part.repeat) break;
            }
            return advanced;
          };
          if (this.pauseRequested) break;
          if (!discover || !plan.search || !this.f95?.memberId) {
            if (this.pendingConfirmations && await verify(null) && active() && !this.pauseRequested) {
              checkpoint = true;
              continue;
            }
            break;
          }
          const before = await invoke<DiscoveryState>("f95_status", { generation });
          if (!active()) return;
          if (!before.enabled) {
            this.linkHint ||= "F95 search is unavailable. Check the F95 connection in Settings.";
            break;
          }
          if (before.job?.active) break;
          if ((before.job?.retryAt || 0) * 1000 > Date.now()) {
            this.f95Problem(before.job?.failure || "rate_limited", before.job?.retryAt);
            retryAfter = Math.max(retryAfter, before.job!.retryAt);
            // Text search and the Website's ID verifier use separate services.
            // Respect the search hold while finishing earlier, settled matches.
            if (this.pendingConfirmations && await verify(null) && active() && !this.pauseRequested) {
              checkpoint = true;
              continue;
            }
            break;
          }
          this.searchingF95 = true;
          this.f95Problem();
          const search = invoke<void>("f95_start", { generation, scan: false, retry: false, automatic: true });
          const [searched, verified] = await Promise.allSettled([search, verify(search)]);
          if (searched.status === "rejected") throw searched.reason;
          if (verified.status === "rejected") throw verified.reason;
          if (!active()) return;
          this.searchingF95 = false;
          const { job } = await invoke<DiscoveryState>("f95_status", { generation });
          if (!active() || !job) return;
          retryAfter = Math.max(retryAfter, job.retryAt);
          if (job.failure === "link_required" || job.failure === "connection_changed") {
            await this.refreshF95();
            if (!active()) return;
          }
          if (job.viaBrowser != null) this.f95Method = job.viaBrowser;
          this.f95Problem(job.failure, job.retryAt);
          if (this.pauseRequested || job.state === "paused" || job.state === "cancelled") {
            this.pauseRequested = true;
            this.linkHint = "F95 search paused. Resume from Settings → F95 connection.";
            break;
          }
          if (job.failure && !this.needsF95SignIn && !this.f95Message) {
            this.linkHint = "F95 search paused. See Settings → F95 connection.";
          }
          if (!job.completed && !verified.value && !this.pendingConfirmations) break;
          discover = !job.failure && job.more;
          checkpoint = true;
        }
        if (active() && retryAfter > 0 && !this.pauseRequested) {
          schedule(retryAfter * 1000);
          this.linkHint ||= "Next provider check at " + new Date(this.nextLinkCheck).toLocaleTimeString() + ".";
        }
      } catch (error) {
        if (active()) {
          this.linkHint = accountError(error);
          if (!this.searchingF95 || this.linkHint === syncTimeout) {
            this.syncFailed = true;
            this.nextInventorySync = Date.now() + 120_000;
            this.linkSummary = "Game linking incomplete. Choose Review matches in the Library.";
          }
          schedule(0);
          // A sync can fail after committing one or more pages. Read just
          // those cards. If nothing committed, keep the existing objects.
          await this.refreshCommitted().catch(() => {});
        }
      } finally {
        if (generation === sessionGeneration) {
          if (ownsSync) this.syncing = false;
          this.scanning = false;
          this.searchingF95 = this.linking = false;
        }
      }
    },
    syncSucceeded() {
      this.lastSync = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      this.syncFailed = false;
      if (this.message === syncTimeout) this.message = "";
      if (this.linkHint === syncTimeout) {
        this.linkHint = "";
        // A background refresh can succeed after the linking retry budget
        // ran out. Continue from the saved page without rescanning folders.
        if (!this.pauseRequested && !this.linking && !this.pairingF95 && this.roots.length) {
          this.rescanOnRetry = false;
          this.nextLinkCheck = Math.max(Date.now(), this.f95RetryAt * 1000);
        }
      }
    },
    async syncAccount(scan: boolean, enroll = false) {
      const generation = sessionGeneration, epoch = backgroundEpoch;
      if (!generation || this.syncing || this.updatePending) return;
      this.syncing = true;
      try {
        const result = await action<{ inventory: InventoryReceipt | null; changedMedia?: string[] }>("desktop_sync", { generation, scan, enroll });
        if (generation !== sessionGeneration || epoch !== backgroundEpoch || this.updatePending) return;
        await this.refresh(this.needsAllDetails, scan ? undefined : result.changedMedia);
        if (generation === sessionGeneration && !this.linking && !this.pairingF95) {
          const previouslyLinked = !!this.f95?.memberId;
          if (await this.refreshF95() && this.f95?.memberId && !previouslyLinked && !this.pauseRequested) {
            this.nextLinkCheck = Date.now();
            this.rescanOnRetry = false;
          }
        }
        if (generation !== sessionGeneration) return;
        this.inventory = result.inventory ?? null;
        this.nextInventorySync = this.inventory ? Date.now() + 120_000 : 0;
        this.syncSucceeded();
        void this.warmF95Covers();
      } catch (error) {
        if (generation === sessionGeneration && epoch === backgroundEpoch && !this.updatePending) {
          this.syncFailed = true;
          this.inventory = null;
          this.nextInventorySync = Date.now() + 120_000;
          this.message = accountError(error);
          await this.refreshCommitted().catch(() => {});
        }
      } finally {
        if (generation === sessionGeneration) this.syncing = false;
      }
    },
    async run(work: () => Promise<string>) {
      if (this.busy) return;
      const generation = sessionGeneration;
      this.busy = true;
      this.message = "";
      try {
        const message = await work();
        if (generation !== sessionGeneration) return;
        this.message = message;
        await this.refresh();
      } catch (error) {
        if (generation !== sessionGeneration) return;
        this.message = String(error);
        // A failed staging attempt has a durable operation receipt.
        try {
          await this.refresh();
        } catch {
          /* Preserve the original operation error. */
        }
      } finally {
        if (generation === sessionGeneration) this.busy = false;
      }
    },
  },
});
