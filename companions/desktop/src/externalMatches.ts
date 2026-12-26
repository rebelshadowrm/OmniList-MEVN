import type { Entry, Media } from "./library";
import { hasProvider, sharedF95Pages, type Family } from "./workFamilies";

export type ExternalState = "linked" | "review" | "unlinked";
export type ExternalMatch = {
  state: ExternalState;
  target: Media;
  reason: string;
  action: "thread" | "page" | "parts" | "none";
  copy?: Entry;
  other?: Media;
};
export function reviewIds(copy?: Entry) {
  if (copy?.f95Choices) return copy.f95Choices;
  const ids = [copy?.f95Work, copy?.f95Reference, copy?.f95ReviewHit, ...copy?.f95Candidates ?? []]
    .flatMap(item => item?.id ? [item.id] : []);
  return [...new Set(ids)];
}
export function reviewQueue(match: ExternalMatch) {
  if (match.state === "linked") return "linked";
  if (match.state === "unlinked") {
    return match.target.f95Lookup === "no-match" && match.target.vndbLookup === "no-match"
      ? "research" : "pending";
  }
  if (match.action === "parts" || match.other || match.target.identity?.state === "conflict" ||
      match.copy?.f95Reason?.startsWith("conflicting_") || match.target.accountThreads?.length) return "conflict";
  if (match.action === "page" && match.target.vndbLookup === "review") return "vndb";
  const count = reviewIds(match.copy).length;
  if (count) return count > 1 ? "multiple" : "single";
  return "conflict";
}
const questions: Record<string, string> = {
  conflicting_recorded_links: "Different F95 links are saved",
  competing_threads: "Several F95 listings fit",
  conflicting_tie_evidence: "Title and developer disagree",
  conflicting_bundled_threads: "Files name different F95 listings",
  conflicting_file_titles: "Files name different games",
  different_named_part: "The listing names a different part",
  forum_suggestions: "Check the forum results",
  similar_titles: "Similar titles need a closer look",
  file_title_match: "Confirm the title from the files",
  filename_match: "Confirm the folder or launcher match",
};

// A match is an identity decision. A cover, publication or filled-in page
// cannot establish a provider ID. Only use fields on the compact summary so
// opening a detail page cannot change the queue or move the current card.
export function pageMatch(game: Media, copies: readonly Entry[], shared: boolean): ExternalMatch {
  const live = copies.filter(e => e.available && !e.embeddedIn);
  const source = game.identity;
  const established = new Set(game.accountThreads ?? []);
  for (const ref of game.providers ?? []) {
    if (ref.provider.toUpperCase() === "F95" && ref.id) established.add(ref.id);
  }
  if (source?.confirmed && source.id) established.add(source.id);
  for (const e of live) {
    if (e.f95Work?.id && ["confirmed_thread","bundled_thread","recorded_link"].includes(e.f95Reason ?? "")) {
      established.add(e.f95Work.id);
    }
  }
  const linked = established.size > 0 || hasProvider(game);
  const thread = live.length ? "thread" : "page";
  function ask(reason: string, copy?: Entry, action: ExternalMatch["action"] = thread): ExternalMatch {
    return { state:"review", target:game, reason, copy, action };
  }
  if (source?.state === "conflict" || established.size > 1) {
    return ask("Different F95 links are saved", live.find(e => e.f95Work));
  }
  if (shared) return ask("Two or more pages share an F95 ID", live[0], "parts");
  const disagrees = live.find(e => e.f95Work?.id && established.size && !established.has(e.f95Work.id));
  if (disagrees || (source?.state === "suggestion" && source.id && established.size && !established.has(source.id))) {
    return ask("Suggested and saved F95 IDs differ", disagrees);
  }
  const reference = !linked && live.find(e => e.f95Reference && !e.f95Work);
  if (reference) return ask("Compare F95 #" + reference.f95Reference!.id +
    (reference.f95Limited ? " · Text search reached its limit" : " · Found by ID"), reference);
  const issue = live.find(e => questions[e.f95Reason || ""] &&
    !(e.f95Work?.id && established.has(e.f95Work.id) && ["file_title_match","filename_match"].includes(e.f95Reason || "")));
  if (issue) {
    if (issue.f95SameTitle) return ask("Several games share this title. Compare developers and choose the listing", issue);
    if (issue.f95Limited && issue.f95Work?.id) return ask("Search reached its limit. Check F95 #" + issue.f95Work.id, issue);
    return ask(questions[issue.f95Reason!], issue);
  }
  if (!established.size && (source?.state === "suggestion" || game.f95Lookup === "review")) {
    return ask(source?.id ? "Check F95 #" + source.id : "Check the F95 candidates", live.find(e => e.f95Work) ?? live[0]);
  }
  // Another connector's optional suggestions do not invalidate a confirmed
  // identity. A direct conflict above still takes precedence.
  if (linked) return {state:"linked", target:game, reason:"Confirmed on F95 or VNDB", action:"none"};
  const partial = live.find(e => e.f95ReviewHit && e.f95Reason === "search_limited");
  if (partial) return ask("Same title in a limited search. Compare F95 #" + partial.f95ReviewHit!.id, partial);
  const recovered = live.find(e => e.f95Choices?.length);
  if (recovered) return ask(recovered.f95Choices!.length > 1
    ? "Several F95 listings fit" : "Check the F95 listing suggested by the game files", recovered);
  if (game.vndbLookup === "review") return ask("Check the VNDB candidates", undefined, "page");
  const reason = game.f95Lookup === "interrupted" ? "F95 search stopped early" :
    game.f95Lookup === "no-title" ? "No usable search title" :
    game.f95Lookup === "no-match" ? "No confirmed match found" :
    game.installed ? "Waiting for a search" : "No saved provider link";
  return {state:"unlinked",target:game,reason,action:thread,copy:live[0]};
}

export function pageMatches(games: Media[], copies: (game:Media)=>Entry[]) {
  const shared = sharedF95Pages(games);
  return new Map(games.map(m => [m.id, pageMatch(m, copies(m), shared.has(m.id))]));
}

// Use one decision per displayed family, even when a filter matched only a
// sibling's alias. Expanded diagnostics always retain the individual states.
export function familyMatches(pages: ReadonlyMap<string,ExternalMatch>, families: ReadonlyMap<string,Family>, visible?: ReadonlySet<string>) {
  const result = new Map(pages);
  for (const family of new Set(families.values())) {
    if (!family.grouped) continue;
    if (family.earlierRecord && family.preferred) {
      // A former launcher name is not an additional part waiting to be linked.
      // Keep the actual earlier state in explicit offline views and diagnostics.
      const active = pages.get(family.preferred);
      if (active && (!visible || visible.has(family.preferred))) result.set(family.earlierRecord,active);
      continue;
    }
    const members = family.games.map(m => pages.get(m.id)).filter((v): v is ExternalMatch => !!v);
    const open = members.find(v => v.state === "review" && v.action === "thread")
      ?? members.find(v => v.state === "review");
    const confirmed = members.find(v => v.state === "linked");
    const missing = members.find(v => v.state === "unlinked");
    const review: ExternalMatch | undefined = open ?? (confirmed && missing ? {
      ...missing, state:"review", reason:"Only some parts have a link", other:confirmed.target,
    } : undefined);
    if (review) for (const game of family.games) result.set(game.id,review);
  }
  return result;
}


// Search decisions may include a complete thread object as the best
// suggestion. Only an established association suppresses the review controls.
export function confirmedThread(copy: {reason:string; savedThread?:string|null; thread?:{id:string}|null}) {
  return copy.savedThread || (["recorded_link","confirmed_thread","bundled_thread"].includes(copy.reason)
    ? copy.thread?.id : undefined);
}
