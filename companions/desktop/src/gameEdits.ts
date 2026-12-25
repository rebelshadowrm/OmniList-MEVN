import type { Media } from "./library";

export interface Progress {
  status: string;
  played: string;
  following: boolean;
}

// Account forms start with account values. Local history has a separate
// field-by-field approval flow, including when the account is still empty.
export function progressDraft(game: Media): Progress {
  if (!game.accountTracked) return {
    status: game.personalState, played: game.playedVersion || "", following: game.followed,
  };
  return {
    status: game.accountPersonalState || "unstarted",
    played: game.accountPlayedVersion || "",
    following: game.accountFollowing === true,
  };
}

export function progressChanges(before: Progress, after: Progress) {
  const patch: Partial<Progress> = {};
  if (after.status !== before.status) patch.status = after.status;
  if (after.played.trim() !== before.played) patch.played = after.played.trim();
  if (after.following !== before.following) patch.following = after.following;
  return patch;
}

// Reopening a saved, pending edit should show the selected values. The
// Website revision and account evidence stay intact for conflict checks.
export function savedSelection(game: Media) {
  const progress = progressDraft(game);
  let rating = game.accountTracked ? game.accountRating : game.rating;
  const statuses: Record<string,string> = {
    planning:"unstarted", playing:"in_progress", "caught-up":"caught_up",
    "on-hold":"on_hold", completed:"completed", dropped:"dropped",
  };
  for (const edit of game.pendingEdits ?? []) {
    if (!game.accountTracked || edit.history || edit.state === "conflict" ||
        edit.revision !== game.accountRevision) continue;
    const patch = edit.patch;
    if (typeof patch.rating === "number") rating = patch.rating;
    if (patch.status && statuses[patch.status]) progress.status = statuses[patch.status];
    if (patch.lastPlayedVersion?.value) progress.played = patch.lastPlayedVersion.value;
    if (typeof patch.following === "boolean") progress.following = patch.following;
  }
  return { progress, rating: rating ?? "" };
}
