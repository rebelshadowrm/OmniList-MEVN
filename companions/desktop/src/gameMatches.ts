import type { Entry, Media } from "./library";
import type { GameFacts } from "./gameFilters";

function normalize(value: string | undefined | null) {
  return (value || "").normalize("NFKC").toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function sourceQuery(value: string) {
  if (/^[1-9]\d{0,14}$/.test(value)) return value;
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.port ||
      !/^(www\.)?f95zone\.(to|com)$/.test(url.hostname)) return "";
    return /^\/threads\/(?:[^/]+\.)?([1-9]\d{0,14})(?:\/|$)/.exec(url.pathname)?.[1] || "";
  } catch { return ""; }
}

// Local suggestions are review evidence only, even when one title is unique.
export function suggestMatches(item: GameFacts, games: Media[], copies: ReadonlyMap<string,Entry[]>, manual = "") {
  const source = sourceQuery(manual.trim());
  const term = normalize(manual);
  const names = new Set([item.title,...item.aliases].map(normalize).filter(Boolean));
  const version = normalize(item.row.accountInterest?.details?.version || item.latest);
  const creator = normalize(item.creator);
  return games.flatMap(game => {
    const entries = copies.get(game.id) || [];
    const refs = [...(game.providers || []), ...(game.importedSources || [])];
    const threads = new Set([...game.accountThreads || [], ...refs.filter(ref => ref.provider.toUpperCase() === "F95").map(ref => ref.id),
      ...entries.flatMap(entry => entry.f95Work ? [entry.f95Work.id] : [])]);
    const aliases = [game.title, ...(game.aliases || []), ...game.details?.aliases || [],
      ...entries.flatMap(entry => [entry.detectedTitle, entry.details.fileIdentity?.title])].map(normalize).filter(Boolean);
    const creators = [game.localDraft?.creator, ...entries.flatMap(entry =>
      [entry.details.fileIdentity?.creator,entry.f95Work?.creator])].map(normalize).filter(Boolean);
    const exact = item.row.provider === "F95" ? threads.has(item.row.externalId) :
      refs.some(ref => ref.provider === item.row.provider && ref.id === item.row.externalId);
    const conflict = item.row.provider === "F95" && [...threads].some(id => id !== item.row.externalId);
    const title = normalize(game.title) === normalize(item.title);
    const alias = aliases.some(name => names.has(name));
    const author = !!creator && creators.includes(creator);
    const release = !!version && entries.some(copy => normalize(copy.version) === version);
    const manualMatch = source ? threads.has(source) : term && (
      [game.id, ...refs.map(ref => ref.id), ...aliases, ...creators].some(value => normalize(value).includes(term)));
    if (manual.trim() ? !manualMatch : !(exact || title || alias || author && release)) return [];
    const evidence = [
      exact && "same source ID", title ? "same title" : alias && "matching alias", author && "same developer",
      release && "same version", game.installed && "installed here", conflict && "different F95 thread",
    ].filter(Boolean).join(" · ");
    return [{media:game.id, title:game.title, conflict, evidence, threads:[...threads],
      score:Number(exact)*20 + Number(title)*7 + Number(alias)*4 + Number(author)*3 +
        Number(release)*2 + Number(game.installed) - Number(conflict)*50}];
  }).sort((a,b) => b.score - a.score || a.title.localeCompare(b.title)).slice(0, manual ? 15 : 5);
}
