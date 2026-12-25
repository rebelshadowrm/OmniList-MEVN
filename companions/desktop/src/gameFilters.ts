import type { Media } from "./library";

export const grades = { S: 9, A: 8, B: 7, C: 6, D: 5 } as const;

export type Interest = {
  id: string;
  state: "watchlist" | "ignored" | "discovered" | "installed";
  verified: boolean;
  privateTracking?: boolean;
  conflict: boolean;
  title?: string;
  revision: number;
  trackingId?: string;
  mediaId?: string;
  details?: {
    title?: string;
    aliases: string[];
    tags: string[];
    description?: string;
    developer?: string;
    version?: string;
    capturedAt?: string;
    links: string[];
  };
  returnUrl?: string;
  tracking?: {
    status: string;
    rating?: number | null;
    progress?: number;
    installedVersion?: string;
    lastPlayedVersion?: string;
    lastPlayedAt?: string;
  };
  installation?: "installed" | "not_installed" | "unknown";
  installedVersion?: string;
  copies?: {available:boolean;version?:string}[];
  saveOnly?: boolean;
  freshness?: "fresh" | "stale" | "unknown";
  latestVersion?: string;
  checkedAt?: string;
  hasUpdate?: boolean | null;
};

export interface Discovery {
  provider: string;
  externalId: string;
  watchedImport?: boolean;
  title: string;
  aliases: string[];
  decision: string;
  exactMedia: string | null;
  accountMedia: string | null;
  identityConflict: boolean;
  media: string | null;
  accountOnly?: boolean;
  accountInterest?: Interest;
  localCopies?: number;
  cached?: boolean;
  inventoryOnly?: boolean;
  discoveredAt?: string;
  candidates: { media: string; title: string }[];
}

export function gameSearch() {
  return {
    query: "", include: "", exclude: "", decision: "all", planned: false,
    installed: "any", play: "any", rating: "any", min: "" as string | number, max: "" as string | number,
    after: "", before: "", update: "any", missing: false, sort: "title",
    pageSize: 25,
  };
}
export type GameSearch = ReturnType<typeof gameSearch>;

const terms = (input: string) => input.split(",").map(x => x.trim().toLowerCase()).filter(Boolean);
const unique = (values: (string | undefined)[]) => [...new Set(values.filter((v): v is string => !!v))];
function isoDay(text?: string | null) {
  const date = text && Date.parse(text);
  return typeof date === "number" && !Number.isNaN(date) ? new Date(date).toISOString().slice(0, 10) : "";
}

export function gameFacts(row: Discovery, game?: Media) {
  const interest = row.accountInterest;
  const details = interest?.details;
  const conflict = row.identityConflict || !!interest?.conflict;
  const privateSummary = interest?.privateTracking && interest.conflict && !interest.verified &&
    !interest.mediaId && !interest.trackingId;
  if (conflict) game = undefined;
  const tracking = !conflict || privateSummary ? interest?.tracking : undefined;
  const title = interest?.title || details?.title || row.title;
  const aliases = unique([row.title, details?.title, ...row.aliases, ...details?.aliases || [],
    game?.title, ...game?.aliases || [], ...game?.details?.aliases || []]).filter(x => x !== title);
  const tags = unique([...details?.tags || [], ...game?.details?.tags || [],
    ...game?.catalog?.metadata.sources.flatMap(source => source.metadata.tags || []) || []]);
  const description = game?.localDraft?.description || details?.description || game?.catalog?.metadata.description || "";
  const creator = game?.localDraft?.creator || details?.developer || "";
  const source = row.provider === "F95" ? "https://f95zone.to/threads/" + row.externalId + "/" : "";
  const links = unique([source, ...details?.links || []]);
  const lastPlayed = [game?.lastPlayed, tracking?.lastPlayedAt].filter((date): date is string => !!isoDay(date))
    .sort((a,b) => Date.parse(b) - Date.parse(a))[0] || "";
  const playedVersion = game?.accountPlayedVersion || tracking?.lastPlayedVersion || game?.playedVersion;
  const played = !!(lastPlayed || playedVersion || game?.localPlayedVersion || game?.seconds || game?.savePlayed ||
    game?.accountProgress || tracking?.progress || ["playing","completed"].includes(game?.accountStatus || tracking?.status || ""));
  const unstarted = !played && !interest?.saveOnly && (game ? matchesGame(game, "unstarted") : tracking?.status === "planning");
  const planned = interest?.state === "watchlist" || (game?.accountStatus || tracking?.status) === "planning";
  const installed = conflict && !privateSummary ? undefined : game?.installed || row.localCopies ? true :
    interest?.installation === "installed" ? true :
    interest?.installation === "not_installed" || game?.installState === "uninstalled" ? false : undefined;
  const rating = game ? ratingFor(game) : tracking?.rating ?? null;
  const localLatest = game?.updateEvidence?.publishedVersion;
  const latest = interest?.latestVersion || localLatest;
  const recordedVersion = interest?.installedVersion || tracking?.installedVersion || game?.accountInstalledVersion;
  const installedVersion = game?.installed ? game.version : recordedVersion;
  const suspect = details?.version && (details.version !== latest || interest?.freshness !== "fresh") &&
    details.version !== installedVersion ? details.version : "";
  // An account comparison made against an older installation does not prove
  // that the updated copy on this PC needs another download.
  const localUpdate = !game?.installed ? undefined : game.releaseState === "newer" ? true :
    ["current","on_disk"].includes(game.releaseState) ? false : undefined;
  const differentRelease = localLatest && interest?.freshness === "fresh" &&
    interest.latestVersion && localLatest !== interest.latestVersion;
  const useAccount = !game?.installed || (game.trustedInstalledVersion && game.version === recordedVersion &&
    game.installations.length === 1 && game.releaseState === "unknown");
  const update = conflict || row.cached || differentRelease ? undefined :
    localUpdate ?? (useAccount && interest?.freshness !== "stale" ? interest?.hasUpdate ?? undefined : undefined);
  const missing = [!description && "description", !creator && "developer", !tags.length && "tags",
    !(latest || details?.version) && "version"].filter(Boolean);
  const haystack = [title, row.provider, row.externalId, interest?.id, interest?.mediaId, ...aliases,
    ...tags, creator, description, latest, installedVersion, playedVersion, details?.version, ...links].join(" ").toLowerCase();
  return {row, game, title, aliases, tags, description, creator, links, lastPlayed, played, unstarted,
    planned, installed, rating, latest, installedVersion, playedVersion, suspect, update, missing, haystack};
}

export type GameFacts = ReturnType<typeof gameFacts>;

export function findGames(rows: GameFacts[], filters: GameSearch) {
  const q = filters.query.trim().toLowerCase();
  const include = terms(filters.include);
  const exclude = terms(filters.exclude);
  const items = rows.filter(item => {
    const {row, game, rating} = item;
    if (!item.haystack.includes(q)) return false;
    const tags = new Set(item.tags.map(tag => tag.toLowerCase()));
    if (include.some(tag => !tags.has(tag)) || exclude.some(tag => tags.has(tag))) return false;
    if (filters.planned && !item.planned || filters.missing && !item.missing.length) return false;
    if (filters.installed === "yes" && item.installed !== true ||
      filters.installed === "no" && item.installed !== false ||
      filters.installed === "unknown" && item.installed != null) return false;
    if (filters.play === "played" && !item.played || filters.play === "unstarted" && !item.unstarted) return false;
    if (filters.rating === "unrated" && (rating != null || !(game || row.accountInterest?.tracking))) return false;
    if (Object.hasOwn(grades, filters.rating) && rating !== grades[filters.rating as keyof typeof grades]) return false;
    if (filters.min !== "" && (rating == null || rating < Number(filters.min)) ||
      filters.max !== "" && (rating == null || rating > Number(filters.max))) return false;
    const day = isoDay(item.lastPlayed);
    if (filters.after && (!day || day < filters.after) || filters.before && (!day || day > filters.before)) return false;
    if (filters.update === "yes" && item.update !== true || filters.update === "no" && item.update !== false ||
      filters.update === "unknown" && item.update != null || filters.update === "suspect" && !item.suspect) return false;
    if (filters.decision === "update") return item.update === true || (!row.cached && !!game?.update);
    if (filters.decision === "installed") return item.installed === true;
    if (Object.hasOwn(grades, filters.decision)) return rating === grades[filters.decision as keyof typeof grades];
    return matchesDiscovery(row, game, filters.decision);
  });
  const byTitle = (a: GameFacts, b: GameFacts) => a.title.localeCompare(b.title, undefined, {numeric:true}) ||
    a.row.provider.localeCompare(b.row.provider) || a.row.externalId.localeCompare(b.row.externalId);
  const byDate = (a: GameFacts, b: GameFacts, sign: number) => {
    if (!a.lastPlayed || !b.lastPlayed) return Number(!!b.lastPlayed) - Number(!!a.lastPlayed);
    return sign * (Date.parse(a.lastPlayed) - Date.parse(b.lastPlayed));
  };
  return items.sort((a,b) => {
    if (filters.sort === "rating") return (b.rating ?? -1) - (a.rating ?? -1) || byTitle(a,b);
    if (filters.sort === "recent") return byDate(a,b,-1) || byTitle(a,b);
    if (filters.sort === "oldest") return byDate(a,b,1) || byTitle(a,b);
    if (filters.sort === "saved") {
      const date = (item: GameFacts) => Date.parse(item.row.accountInterest?.details?.capturedAt || item.row.discoveredAt || "") || 0;
      return date(b) - date(a) || byTitle(a,b);
    }
    return byTitle(a,b);
  });
}

export function resolvedGame(row: Discovery, games: ReadonlyMap<string, Media>) {
  if (row.identityConflict || row.accountInterest?.conflict) return;
  const ids = new Set([row.accountMedia, row.media, row.exactMedia].filter(Boolean));
  if (ids.size !== 1) return;
  return games.get(ids.values().next().value!);
}

export const ratingFor = (game: Media) => game.accountTracked ? game.accountRating ?? null : game.rating;

// A settings file or an installation is not a played game. A real slot
// counts even if Desktop did not observe the launch that created it.
export function playedGame(game: Media) {
  return !!(game.lastPlayed || game.playedVersion || game.accountPlayedVersion || game.localPlayedVersion ||
    game.seconds || game.accountProgress || game.savePlayed ||
    ["in_progress", "playing", "caught_up", "completed"].includes(game.personalState) ||
    ["playing", "caught-up", "completed"].includes(game.accountStatus || ""));
}

export function matchesGame(game: Media, filter: string): boolean {
  switch (filter) {
    case "installed": return game.installed;
    case "uninstalled": return game.installState === "uninstalled";
    case "played": return playedGame(game);
    case "unstarted":
      return !playedGame(game) && ["unstarted", "planning"].includes(game.personalState) &&
        (!game.accountStatus || ["unstarted", "planning"].includes(game.accountStatus));
    case "unrated": return ratingFor(game) === null;
    case "update": return !!game.update || game.releaseState === "newer";
    case "unresolved": return !!game.review.length || game.installState === "unavailable" ||
      game.releaseState === "uncertain";
    default: return Object.hasOwn(grades, filter) && ratingFor(game) === grades[filter as keyof typeof grades];
  }
}

export function matchesDiscovery(row: Discovery, game: Media | undefined, filter: string) {
  const state = row.accountInterest?.state;
  switch (filter) {
    case "all": return true;
    case "interested": return state ? state === "watchlist" : !!row.watchedImport && row.decision !== "dismissed";
    case "ignored": return row.decision === "dismissed" || state === "ignored";
    case "pending": return row.decision === "pending" && !row.accountMedia && state !== "ignored";
    case "linked": return !!game && (!!row.accountMedia || row.decision === "linked");
    case "unresolved": return !game || row.identityConflict || matchesGame(game, filter);
    case "dismissed": return row.decision === filter;
    default: return !!game && matchesGame(game, filter);
  }
}
