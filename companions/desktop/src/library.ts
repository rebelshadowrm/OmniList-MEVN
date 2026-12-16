import { defineStore } from "pinia";
import { invoke } from "@tauri-apps/api/core";

export type LibraryAction = "version" | "category" | "saves" | "installations";

export interface Entry {
  importEvidence?: { category: string; grade: string; source: string } | null;
  f95Work?: { id: string; title: string; creator: string } | null;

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
  launcher: string | null;
  saves: string[];
  details: {
    engine?: string;
    playCandidate?: string | null;
    primarySave?: string | null;
    namespaceSource?: string | null;
    locations: { path: string; provenance: string; persistent: boolean; slots?: number; state?: string }[];
    coverage: string;
    launchers: string[];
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
export interface Media {
  engine?: string;
  accountTracked?: boolean;
  accountStatus?: string | null;
  accountProgress?: number | null;
  savesFound?: boolean;
  personalState: string;
  companionLinked: boolean;
  syncedCollections: string[];
  playedVersion: string | null;
  localPlayedVersion?: string | null;
  accountPlayedVersion?: string | null;
  accountInstalledVersion?: string | null;
  lastInstalledVersion: string | null;
  installState: string;
  followed: boolean;
  releaseState: string;
  updateEvidence?: {
    ready: { installation: string; version: string } | null;
    publishedVersion: string | null;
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
export const action = <T>(op: string, fields: Record<string, unknown> = {}) =>
  invoke<T>("library_action", { request: { op, ...fields }, generation: sessionGeneration });
export interface LinkStatus {
  state: "connected" | "disconnected" | "pending" | "expired" | "denied";
  user?: string;
  origin?: string;
  generation?: string;
  retryAfterMs?: number;
  revoked?: boolean;
}
export const useLibrary = defineStore("library", {
  state: () => ({
    roots: [] as string[],
    entries: [] as Entry[],
    media: [] as Media[],
    directories: [] as Directory[],
    busy: false,
    account: "",
    accountOrigin: "",
    accountGeneration: "",
    syncing: false,
    message: "",
  }),
  actions: {
    setAccount(status: LinkStatus) {
      if (sessionGeneration !== (status.generation || "")) {
        this.roots = [];
        this.entries = [];
        this.media = [];
        this.directories = [];
        this.message = "";
        this.syncing = false;
      }
      this.account = status.user || "";
      this.accountOrigin = status.origin || "";
      this.accountGeneration = status.generation || "";
      sessionGeneration = this.accountGeneration;
    },
    async refresh() {
      const generation = sessionGeneration;
      const snapshot = await action<Library>("library");
      if (generation === sessionGeneration) Object.assign(this, snapshot);
    },
    async addStorage(path: string | null, legacy: boolean, enroll = false, provisional = false) {
      const generation = sessionGeneration;
      await action("desktop_adopt", { path, legacy, enroll, provisional });
      if (generation !== sessionGeneration || !path) return;
      await action("scan_root", { path });
      if (generation === sessionGeneration && enroll) await this.syncAccount(false, true);
    },
    async syncAccount(scan: boolean, enroll = false) {
      const generation = sessionGeneration;
      if (!generation || this.syncing) return;
      this.syncing = true;
      try {
        await action("desktop_sync", { generation, scan, enroll });
      } catch (error) {
        if (generation === sessionGeneration) this.message = String(error);
      } finally {
        if (generation === sessionGeneration) {
          try { await this.refresh(); } catch (error) {
            if (generation === sessionGeneration && !this.message) this.message = String(error);
          }
          if (generation === sessionGeneration) this.syncing = false;
        }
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
        this.busy = false;
      }
    },
  },
});
