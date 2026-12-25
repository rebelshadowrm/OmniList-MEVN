import type { Entry, Media } from "./library";

export type Grade = 5 | 6;
export const gradeName = (value?: number | null) =>
  value === 6 ? "C · 6" : value === 5 ? "D · 5" : value == null ? "Unrated" : String(value);

export function gradeCandidates(games: Media[], entries: Entry[]) {
  const available = new Map<string, Entry[]>();
  for (const copy of entries) {
    if (copy.available && !copy.embeddedIn) {
      const group = available.get(copy.media) || [];
      group.push(copy);
      available.set(copy.media, group);
    }
  }
  return games.flatMap(game => {
    const copies = available.get(game.id);
    if (!copies?.length) return [];
    const sources = new Map<string,Set<number>>();
    function add(source: string, rating?: number | null) {
      if (rating == null || !Number.isFinite(rating)) return;
      const ratings = sources.get(source) || new Set<number>();
      ratings.add(rating);
      sources.set(source, ratings);
    }
    function tier(source: string, grade?: string | null) {
      const values = new Map([["S",9],["A",8],["B",7],["C",6],["D",5]]);
      add(source, values.get(grade?.trim().toUpperCase() || ""));
    }
    for (const copy of copies) {
      tier("Folder", copy.folderGrade);
      tier("Imported grade", copy.importEvidence?.grade);
    }
    tier("Local category", game.details?.category);
    add("Local rating", game.localRating ?? (game.accountTracked ? null : game.rating));
    const proposed = new Set([...sources.values()].flatMap(set => [...set]));
    if (!proposed.size && game.accountTracked) add("Account", game.accountRating);
    const evidence = [...sources].flatMap(([source,ratings]) =>
      [...ratings].map(rating => source + " " + gradeName(rating)));
    const pick = proposed.size === 0 ? game.accountRating : proposed.size === 1 ? [...proposed][0] : null;
    const grade: Grade | undefined = pick === 5 || pick === 6 ? pick : undefined;
    const candidate = [5,6].some(n => proposed.has(n) || game.accountRating === n);
    const blocked = !game.accountTracked ? "Link this game to the account first" :
      game.pendingEdits?.length ? "Resolve the pending edit first" : "";
    return [{game, copies, grade, candidate, blocked, evidence, mixed: proposed.size > 1}];
  }).sort((a,b) => a.game.title.localeCompare(b.game.title, undefined, {numeric:true}));
}
