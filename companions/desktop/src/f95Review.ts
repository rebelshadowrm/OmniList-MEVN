import { action, type Entry, type Media } from "./library";

export type Listing = NonNullable<Entry["f95Candidates"]>[number];
export type Thread = Pick<Listing,"id" | "title" | "creator">;
export type RankedCopy = {installation: string; evidence: string; rankedCandidates?: Listing[]};
export type ThreadPreview = {
  thread: Thread;
  fromSearch: boolean;
  canEnrich: boolean;
  byId?: boolean;
  canLookup?: boolean;
  listingSource?: "local" | "search" | "saved-id" | "checker-cache";
  listedVersion?: string;
  expiresAt?: number;
  reviewToken: string;
};

// A lookup can replace a title or developer without changing the thread ID.
// Never display evidence from a different edition or an older attribution.
type Choice = Pick<Thread,"id"|"title"> & {creator?: string};
export function sameListing(a?: Choice | null, b?: Choice | null) {
  return !!a && !!b && a.id === b.id && a.title === b.title && a.creator === b.creator;
}

export function cluesFor(thread: Choice, rankedCandidates?: Listing[], sourceShown = false) {
  const ranked = rankedCandidates?.find(item => sameListing(item, thread));
  return [!sourceShown && ranked?.byId && "Saved F95 listing by number", ranked?.listedVersion && "Listed version " + ranked.listedVersion,
    ...(ranked?.clues || [])].filter(Boolean).join(" · ");
}

export function reviewScope(media: string, games: readonly Media[]) {
  const game = games.find(row => row.id === media || row.localMediaIds?.includes(media));
  return new Set([media, game?.id || media, ...(game?.localMediaIds || [])]);
}

// The installation, evidence and listing behind the token are checked again
// by Desktop on confirm. Never substitute the original search result here.
export async function previewThread(installation: string, evidence: string, reference: string) {
  const answer = await action<ThreadPreview>("f95_review_thread", {
    installation, evidence, reference, mode: "preview",
  });
  if (!answer?.thread?.id || !answer.reviewToken?.trim() ||
      typeof answer.fromSearch !== "boolean" || typeof answer.canEnrich !== "boolean" ||
      (answer.byId && (!answer.fromSearch || answer.expiresAt !== undefined || answer.listingSource !== "saved-id")) ||
      (answer.canLookup && (answer.fromSearch || answer.byId || answer.canEnrich)) ||
      (/^\d+$/.test(reference) && answer.thread.id !== reference)) {
    throw new Error("Desktop could not verify the preview. Check the thread again.");
  }
  return answer;
}

export function canLookUp(preview: ThreadPreview) {
  return preview.canLookup === true && !preview.fromSearch && !preview.byId && !preview.canEnrich &&
    /^[1-9]\d{0,14}$/.test(preview.thread.id);
}

export const lookupDisclosure = "Only the F95 thread number goes to F95Checker.";

export async function lookupThread(installation: string, evidence: string, preview: ThreadPreview) {
  if (!canLookUp(preview)) throw new Error("Preview the F95 thread number first.");
  const answer = await action<ThreadPreview>("f95_review_thread", {
    installation, evidence, reference: preview.thread.id, mode: "lookup", reviewToken: preview.reviewToken,
  });
  if (!answer?.thread || answer.thread.id !== preview.thread.id ||
      !answer.thread.title?.trim() || !answer.thread.creator?.trim() || answer.byId !== true ||
      answer.fromSearch !== false || typeof answer.canEnrich !== "boolean" || answer.canLookup !== false ||
      answer.listingSource !== "checker-cache" || !answer.reviewToken?.trim() ||
      answer.reviewToken === preview.reviewToken || !answer.expiresAt || answer.expiresAt * 1000 <= Date.now()) {
    throw new Error("Desktop could not verify this public listing. Check the thread again.");
  }
  return answer;
}

export function sourceLabel(preview: ThreadPreview) {
  if (preview.listingSource === "checker-cache") {
    return ["F95Checker public listing", preview.listedVersion && "Listed version " + preview.listedVersion].filter(Boolean).join(" · ");
  }
  return preview.byId ? "Saved F95 listing by number" : "Saved F95 search";
}

export function confirmationEffect(preview: ThreadPreview) {
  const outcome = (preview.fromSearch || preview.byId) && preview.canEnrich
    ? "Desktop can fill in the existing page or combine a placeholder with the verified F95 page."
    : "This saves a local link. If OmniList already has a verified page for the thread, Desktop can use it."
  return outcome + " Ratings, progress and saves stay unchanged.";
}

export const undoEffect = "Undo removes this local match and stops Desktop from choosing it again automatically. Details already saved on OmniList stay in place.";
