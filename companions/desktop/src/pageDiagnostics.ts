import type { Media } from "./library";
import { playedGame } from "./gameFilters";

export const sourceLabels: Record<string, string> = {
  "": "Any page source",
  "f95-data": "Verified F95 on page", "vndb-data": "Verified VNDB on page",
  f95: "F95 only", vndb: "VNDB only", both: "F95 and VNDB",
  neither: "Neither verified on page", unlinked: "No OmniList binding",
};
export function pageSources(game: Media) {
  if (!game.accountTracked) return "unlinked";
  const f95 = game.accountProviders?.includes("F95");
  const vndb = game.accountProviders?.includes("VNDB");
  return f95 && vndb ? "both" : f95 ? "f95" : vndb ? "vndb" : "neither";
}
// Verification is independent of whether other page fields need attention.
export function matchesSource(game: Media, filter: string) {
  if (!filter) return true;
  if (filter === "f95-data" || filter === "vndb-data") {
    return !!game.accountTracked &&
      !!game.accountProviders?.includes(filter === "f95-data" ? "F95" : "VNDB");
  }
  return pageSources(game) === filter;
}
export const lookupLabels: Record<string, string> = {
  "": "Any lookup status",
  verified: "Verified on page", known: "Local ID only", suggested: "Suggested ID",
  pending: "Not searched", "no-title": "Needs a file title or scan",
  "no-match": "Searched, no match", review: "Review matches",
  interrupted: "Search incomplete", unavailable: "No current installation",
};
export function lookupState(game: Media) {
  if (game.identity?.state === "conflict") return "review";
  if (game.accountTracked && game.accountProviders?.includes("F95")) return "verified";
  if (game.identity?.local) return "known";
  if (game.identity?.state === "suggestion") return "suggested";
  return game.f95Lookup || (game.installed ? "pending" : "unavailable");
}
export const vndbLabels: Record<string, string> = {
  "": "Any lookup status", verified: "Verified on page", queued: "Queued",
  waiting: "Waiting for retry", review: "Review candidates", "no-match": "Searched, no match",
  incomplete: "Search incomplete", skipped: "Not searched",
};
export function vndbState(game: Media) {
  if (game.accountTracked && game.accountProviders?.includes("VNDB")) return "verified";
  return game.vndbLookup || "skipped";
}
const states: Record<string, string> = {
  playing: "Playing", in_progress: "Playing", completed: "Completed", "caught-up": "Caught up",
  caught_up: "Caught up", "on-hold": "On hold", on_hold: "On hold", paused: "Paused",
  dropped: "Dropped", replaying: "Replaying",
};
export function playLabel(game: Media) {
  const state = game.accountStatus || game.personalState;
  if (states[state]) return states[state];
  if (playedGame(game) && !game.statusChosen) return "Played";
  if (game.accountStatus === "planning" || state === "planning") return "Plan to play";
  return state === "unstarted" ? "Unstarted" : "Unknown";
}
