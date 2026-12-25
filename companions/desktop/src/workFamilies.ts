import type { Media, Entry } from "./library";

export const displayName = (game: Media) => game.displayTitle || game.title;
export const hasProvider = (game: Media) =>
  !!game.identity?.confirmed || !!game.accountThreads?.length ||
  !!game.accountProviders?.some(p => p === "F95" || p === "VNDB") ||
  !!game.providers?.some(p => /^(F95|VNDB)$/i.test(p.provider));
export const hasMetadata = (game: Media) => !!game.identity?.metadataFrom?.length;
export const knownPublication = (game: Media) => !!game.identity?.release ||
  !!game.published?.some(p => !!p.version);

// A display family is optional. Distinct tracked pages for one established
// local ID need review even if grouping has been disabled or titles differ.
export function sharedF95Pages(games: Media[]) {
  const first = new Map<string, Media>(), shared = new Set<string>();
  for (const game of games) {
    const info = game.identity;
    if (!game.accountTracked || !game.accountEntity || !info?.local || !info.id || info.state === "conflict") continue;
    const other = first.get(info.id);
    if (!other) first.set(info.id, game);
    else if (other.accountEntity !== game.accountEntity) {
      shared.add(other.id);
      shared.add(game.id);
    }
  }
  return shared;
}

// Labels on a private detail page only. No directory checks or path-based matching.
// Equal titles and versions can also share a folder name under different roots.
export function releaseLabels(choices: { id: string; label: string; path?: string }[]) {
  const rows = choices.map(item => ({
    ...item, key: normalized(item.label), parts: item.path?.split(/[\\/]/).filter(Boolean) ?? [],
  }));
  const labels = new Map<string, string>();
  for (const row of rows) {
    const others = rows.filter(x => x !== row && x.key === row.key);
    if (!others.length) { labels.set(row.id, row.label); continue; }
    let hint = "";
    for (let count = 1; count <= row.parts.length; count++) {
      const tail = row.parts.slice(-count).join("\\");
      if (others.every(x => normalized(x.parts.slice(-count).join("\\")) !== normalized(tail))) {
        hint = tail;
        break;
      }
    }
    if (!hint) {
      const ids = [row.id, ...others.map(x => x.id)].sort();
      hint = "Entry " + (ids.indexOf(row.id) + 1);
    }
    labels.set(row.id, row.label + " · " + hint);
  }
  return labels;
}

export type Family = {
  id: string;
  games: Media[];
  suggested: boolean;
  grouped: boolean;
  reason: string;
  thread?: string;
  confirmedThread?: boolean;
  title: string;
  personal?: boolean;
  preferred?: string;
  earlierRecord?: string;
};
const normalized = (s?: string) => s?.normalize("NFC").trim().toLowerCase() || "";
const key = (s?: string) => normalized(s).replace(/[^\p{L}\p{N}]/gu, "");
const pathParts = (s: string) => s.split(/[\\/]/).filter(Boolean);
const exeName = (entry: Entry) => pathParts(entry.launcher || "").at(-1)?.replace(/\.(?:exe|app|sh|html?)$/i, "") || "";
const permitted = (s: string) => s.length >= 4 && !/^(?:game|games|default|project|project1|launcher|start|startgame|index|play|main|unreal|unity|mygame|windows|application|gameexe|renpy|\d+)$/.test(s);
const natural = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const words = (value: string) => value.normalize("NFC")
  .replace(/([a-z])([A-Z])/g, "$1 $2").replace(/(\d)(?=[A-Za-z])/g, "$1 ").replace(/[^\p{L}\p{N}.]+/gu, " ")
  .replace(/(?<!\d)\.|\.(?!\d)/g, " ").trim();

// Series names affect layout and search only. Keep sequel numbers until
// full local package evidence or a named collection corroborates them.
const partMarker = /\b(season|chapter|episode|book|volume|week|part|vol|ep|ch|s|w)s?\s*(0*[1-9]\d{0,2}(?:\.\d+)?|one|two|three|four|five|six|seven|eight|nine|ten)(?![\d.]|\p{L}{2,})/iu;
const ordinalMarker = /\b(first|second|third|fourth|fifth)\s+(season|chapter|book|part|episode)\b/i;
const namedMarker = /\b(epilogue|prologue|afterword|prequel|remake|remaster(?:ed)?|redux|spin off|side story)\b/i;
const editionMarker = /\b(deluxe|definitive|extended|gold|collector|slim|demo|director s cut|uncensored|censored|supporter|remake|remaster(?:ed)?|redux|beta|alpha|trial|patreon)\b/gi;
const namedNumbers = ["one","two","three","four","five","six","seven","eight","nine","ten"];
const ordinalNumbers = ["first","second","third","fourth","fifth"];
const fullPart: Record<string, string> = { s:"Season", ch:"Chapter", ep:"Episode", w:"Week", vol:"Volume" };
const capitalize = (s: string) => s[0].toUpperCase() + s.slice(1).toLowerCase();
function reading(value: string) {
  // Preserve explicit plural ranges before punctuation is discarded. A
  // singular "Chapter 4-1.00" is a chapter followed by a version number.
  const plain = words(value.replace(
    /(?<![\p{L}\p{N}])(chapters|episodes|weeks|books|volumes|parts)[_\s]*0*([1-9]\d{0,2})\s*[-–—]\s*0*([1-9]\d{0,2})(?![\p{L}\p{N}.]|\s*%)/giu,
    (raw, unit, first, last) => +last > +first ? unit + " " + first + " to " + last : raw,
  ));
  const numbered = partMarker.exec(plain);
  const ordinal = ordinalMarker.exec(plain);
  const named = namedMarker.exec(plain);
  const index = Math.min(numbered?.index ?? Infinity, ordinal?.index ?? Infinity, named?.index ?? Infinity);
  let label = "";
  if (numbered && numbered.index === index) {
    const number = normalized(numbered[2]);
    const n = namedNumbers.indexOf(number);
    label = (fullPart[normalized(numbered[1])] ?? capitalize(numbered[1])) + " " +
      (n >= 0 ? n + 1 : number.replace(/^0+(?=\d)/, ""));
    const tail = plain.slice(index + numbered[0].length);
    if (label.startsWith("Season ")) {
      const next = /\b(?:episode|chapter|ch|ep|c|e)\s*0*([1-9]\d*(?:\.\d+)?)/i.exec(tail);
      if (next) label += (/^e/i.test(next[0]) ? " · Episode " : " · Chapter ") + next[1];
    }
    const through = /^\s+to\s+([1-9]\d*)(?![\d.])/i.exec(tail);
    if (through && Number(through[1]) > Number(number)) {
      if (/^[a-z]+s\s*\d/i.test(numbered[0])) label = label.replace(/^(\w+) /,"$1s ");
      label += "–" + through[1];
    }
  } else if (ordinal && ordinal.index === index) {
    label = capitalize(ordinal[2]) + " " + (ordinalNumbers.indexOf(normalized(ordinal[1])) + 1);
  } else if (named) label = capitalize(named[1]);
  const series = plain.slice(0,index)
    .replace(/\s+(?:version\s*|v\s*)?\d+(?:\.\d+)+(?:[a-z]{0,3})?(?:\s+.*)?$/i, "").trim();
  return { base:key(series), series, label };
}
function parsePackage(entry: Entry) {
  const rawExe = exeName(entry);
  const exe = reading(rawExe), title = reading(entry.detectedTitle || "");
  const folders = pathParts(entry.path).slice(-4).reverse();
  const hints = [title.label, exe.label, reading(entry.version || "").label,
    ...folders.map(f => reading(f).label)].filter(Boolean);
  // A chapter inside a season remains independently selectable.
  const season = hints.find(h => h.startsWith("Season ") && h.includes(" · ")) ??
    hints.find(h => h.startsWith("Season "));
  let label = hints.find(h => !h.startsWith("Season ")) || "";
  if (season) label = label && !season.includes(" · ") ? season + " · " + label : season;
  if (!label && permitted(title.base) && permitted(exe.base) && exe.base !== title.base &&
      folders.some(folder => key(folder).startsWith(title.base + exe.base))) label = rawExe;
  // Both AIR renderers play the same part. A later version in another
  // renderer must never silently override the user's preferred launcher.
  const renderer = entry.details?.engine !== "Adobe AIR" ? "" :
    entry.details.titleSource === "Adobe AIR application descriptor · software" ? "Software rendering" :
    entry.details.titleSource === "Adobe AIR application descriptor · direct" ? "Direct rendering" : "";
  const edition = [...distinct([entry.version || "", entry.detectedTitle || "", rawExe, ...folders.slice(0,3)]
    .flatMap(s => words(s).match(editionMarker) || []))].sort().join("|");
  const flavor = [edition, renderer].filter(Boolean).join("|");
  const declared = !!entry.packageTitleDeclared;
  const stem = key(rawExe);
  const folderMatches = !!stem && folders.slice(0,2).some(folder => key(folder).startsWith(stem));
  // A named chapter can ship with a shortened launcher followed by a build
  // number. Require the full declared work and matching package directory.
  const [first,...rest] = title.series.split(/\s+/);
  const short = rawExe.split(/\d+\.\d+/)[0];
  const abbreviated = declared && title.label && folderMatches && first.length >= 5 &&
    rest.join("").length >= 3 && key(short) === key(first.slice(0,3) + rest.join(""));
  // An engine port may have only an acronym in its executable and manifest.
  // The expanded parent, a declared creator and a separately installed
  // full-name package are all required. Acronyms alone carry no weight.
  let port = "";
  if (declared && entry.packageCreator && title.base === exe.base && /^[a-z]{3,6}$/.test(exe.base)) {
    for (const folder of folders.slice(1,3)) {
      const name = reading(folder);
      if (name.base.length >= 10 && key(name.series.split(/\s+/).map(w => w[0]).join("")) === exe.base) {
        port = name.base;
        break;
      }
    }
  }
  return { entry, rawExe, exe, title, label, flavor, renderer, folders, declared, folderMatches, abbreviated, port };
}
type Evidence = ReturnType<typeof parsePackage>;
// Unchanged rows keep their object identity when a detail pane refreshes.
// Parsing one newly opened entry must not tokenize the other 700 paths.
const packages = new WeakMap<Entry,Evidence>();
function packageInfo(entry: Entry) {
  let info = packages.get(entry);
  if (!info) {
    info = parsePackage(entry);
    packages.set(entry,info);
  }
  return info;
}
export function installationTerms(entry: Entry) {
  const info = packageInfo(entry);
  return [entry.detectedTitle, entry.partView?.label, entry.version, info.label, info.renderer,
    readablePath(entry.path), entry.launcher && readablePath(entry.launcher),
    info.rawExe, ...info.folders].filter((s):s is string => !!s);
}
type Card = { game: Media; items: Evidence[] };
const distinct = (values: (string | undefined)[]) => new Set(values.map(normalized).filter(Boolean));
const launcherPath = (copy: Entry) => copy.launcher && normalized(readablePath(copy.launcher)).replaceAll("\\", "/");
function launchKeys(entries: Entry[]) {
  const known = new Map<string,string>();
  for (const entry of entries) {
    const path = launcherPath(entry);
    if (path && entry.launchIdentity) known.set(path,entry.launchIdentity);
  }
  return (entry: Entry) => {
    const path = launcherPath(entry);
    const id = entry.launchIdentity || (path && known.get(path));
    return id ? "id:" + id : path ? "path:" + path : "record:" + entry.id;
  };
}
export function installationsFor(game: Media, index: Map<string,Entry>) {
  return (game.installations || []).map(id => index.get(id)).filter((row): row is Entry => !!row && !row.embeddedIn);
}
export function physicalCount(entries: Entry[]) {
  const available = entries.filter(e => e.available && !e.embeddedIn);
  return available.length < 2 ? available.length : new Set(available.map(launchKeys(available))).size;
}

// The store uses immutable snapshots and replaces both arrays when applying
// a patch. Share the index while the list and the sidebar are both mounted.
const cache = new WeakMap<Media[],{entries:Entry[]; index:Map<string,Family>}>();
export function libraryFamilies(games: Media[], entries: Entry[]) {
  const last = cache.get(games);
  if (last?.entries === entries) return last.index;
  const index = releaseFamilies(games,entries);
  cache.set(games,{entries,index});
  return index;
}

// Title and thread collisions are common. A proposal can join a display
// group only with matching local package evidence. A detected name and
// launcher must both support local grouping, and a named part or series
// folder must corroborate any difference in provider identifiers.
function compatible(cards: Card[], shared?: string, port?: string) {
  // A formerly undecided lookup may resolve to two different catalog works.
  // Keep the exact-package veto when the ordinary folder rule takes over.
  if (!shared && cards.length === 2) {
    const [a,b] = cards.map(declaredPackage);
    if (a && b && a.directory === b.directory && !consistentPackages([a,b])) return false;
  }
  const games = cards.map(c => c.game);
  const credits = distinct(games.map(g => g.identity?.creator));
  const packageCredits = distinct(cards.flatMap(c => c.items.map(i => i.entry.packageCreator)));
  const engines = distinct(games.map(g => g.engine));
  const otherIds = distinct(games.flatMap(g => (g.providers || [])
    .filter(p => p.provider.toUpperCase() === "VNDB").map(p => p.id)));
  if (credits.size > 1 || packageCredits.size > 1 || otherIds.size > 1) return false;
  if (engines.size <= 1) return true;
  if (port && !credits.size) return true;
  if ((!port && !(shared && games.some(g => g.identity?.confirmed))) ||
      credits.size !== 1 || packageCredits.size !== 1) return false;
  const credit = (s:string) => key(s).replace(/(?:games|studio|productions)$/, "");
  const studio = credit([...credits][0]);
  return studio.length >= 4 && studio === credit([...packageCredits][0]);
}
function titleInFolder(base: string, folder: string) {
  return base.startsWith(folder) ? base : base.startsWith("the"+folder) ? base.slice(3) : base;
}
const folderCache = new WeakMap<Evidence, string | null>();
function seriesFolder(item: Evidence) {
  if (!folderCache.has(item)) folderCache.set(item, findSeriesFolder(item) ?? null);
  return folderCache.get(item) ?? undefined;
}
function findSeriesFolder(item: Evidence) {
  // e.g. a parent called "Project" with Project, Project 2 and Project 3.
  // Common storage labels or a sequel number by itself carry no weight.
  for (const parent of item.folders.slice(1)) {
    const stem = key(parent);
    if (!permitted(stem) || /^(?:unsorted|unstarted|finished|unfinished|installed|downloads|inbox|archive)$/.test(stem)) continue;
    const supports = (name: string) => {
      const base = titleInFolder(name,stem);
      return base === stem || (base.startsWith(stem) &&
        /^(?:[1-9]\d?(?!\d)|ii$|iii$|iv$)/.test(base.slice(stem.length)));
    };
    if (supports(item.title.base) && supports(item.exe.base)) return parent;
    // A short project code needs an expanded parent directory AND either
    // a matching full launcher name or a numbered package and launcher.
    // Never group arbitrary acronyms or generic "Game.exe" launchers.
    const initials = key(words(parent).split(/\s+/).map(w => w[0]).join(""));
    if (initials.length >= 2 && item.title.base === initials &&
        key(item.folders[0]).startsWith(item.exe.base) &&
        (item.exe.base === stem || (initials.length >= 3 && item.exe.base === initials && !!item.label)))
      return parent;
    if (stem === item.title.base && item.entry.packageTitleDeclared && permitted(item.exe.base) &&
        item.folders.some(f => key(f).startsWith(stem + item.exe.base))) return parent;
  }
}
function corroborates(card: Card, title: string) {
  const i = card.game.identity;
  if (i?.confirmed || i?.aliasSupported) return true;
  const initials = key(i?.title?.split(/\s+/).map(w => w[0]).join(""));
  return permitted(title) && !!card.items.length && card.items.every(item => {
    if (item.title.base === title) return item.exe.base === title || key(item.folders[0]).startsWith(title) ||
      (!!item.title.label && item.entry.packageTitleDeclared);
    return initials.length >= 3 && item.title.base === initials && item.exe.base === initials &&
      !!item.entry.packageCreator && item.folders.some(f => key(f).startsWith(title));
  });
}

// Some series use distinct project IDs for every part. Only accept a named
// parent shared on disk, not two similarly named folders on different roots.
type SeriesHint = { directory:string; title:string; kind:"base"|"extra"|"season"; label:string };
const hints = new WeakMap<Evidence,SeriesHint | null>();
function seriesHint(item: Evidence) {
  if (!hints.has(item)) hints.set(item,findSeriesHint(item) ?? null);
  return hints.get(item) ?? undefined;
}
function findSeriesHint(item: Evidence): SeriesHint | undefined {
  if (!item.entry.launcher || !item.entry.available) return;
  const season = /^Season ([1-9]\d?)\b/.exec(item.label)?.[1];
  const product = item.declared && item.folderMatches && item.title.base === item.exe.base;
  if (!season && !product) return;
  const folders = item.folders;
  for (let depth=1;depth<folders.length;depth++) {
    const parent = folders[depth];
    const names = parent.split(/\s+(?:_{2,}|-{2,}|[–—|])\s+/);
    const title = names.at(-1)!.replace(/([a-z])([A-Z])/g,"$1 $2");
    const stem = key(title);
    if (stem.length < 8 || !permitted(stem) || /\d$/.test(stem)) continue;
    let kind:SeriesHint["kind"] | undefined, label = "";
    if (season && names.length === 2) {
      // For a directory listing two names, both packages must independently
      // repeat the displayed series and season in a title, launcher and folder.
      const matches = (s:ReturnType<typeof reading>) =>
        s.base === stem + season || (s.base === stem && /^Season (\d+)\b/.exec(s.label)?.[1] === season);
      if (matches(item.title) && matches(item.exe) && folders.slice(0,depth).some(f => {
        const parsed = reading(f);
        return matches(parsed) && /^Season (\d+)\b/.exec(parsed.label)?.[1] === season;
      })) kind = "season";
    } else if (product && names.length === 1) {
      const part = /\b(Origins|After Story|Interlude)$/i.exec(item.title.series)?.[1];
      const roman = /\s(II|III|IV)$/i.exec(item.title.series)?.[1];
      if (item.title.base === stem && !item.label) kind = "base";
      else if (part && item.title.base === stem + key(part) && /^(?:Episode|Chapter|Part) \d/.test(item.label) &&
          reading(folders[0]).label === item.label) {
        kind = "extra";
        label = capitalize(part);
      } else if (roman && stem.length >= 12 && !/\d/.test(stem) && !item.label) {
        // A single omitted interior letter is credible only beside a package
        // spelling the full title, with the Roman part in both title and EXE.
        const base = item.title.base.slice(0,-roman.length);
        if (base.length !== stem.length-1) continue;
        for (let at=4;at<stem.length-3;at++) {
          if (base === stem.slice(0,at)+stem.slice(at+1)) {
            kind = "extra";
            label = "Part " + roman.toUpperCase();
            break;
          }
        }
      }
    }
    if (kind) {
      const directory = normalized(readablePath(item.entry.path)).split(/[\\/]/).slice(0,-depth).join("/");
      return {directory,title,kind,label};
    }
  }
}
function companionParts(items: Evidence[]) {
  if (items.length !== 2) return;
  const first = seriesHint(items[0]), second = seriesHint(items[1]);
  if (!first || !second || first.directory !== second.directory) return;
  const seasons = first.kind === "season" && second.kind === "season" &&
    items[0].label.split(" · ")[0] !== items[1].label.split(" · ")[0];
  if (seasons || (first.kind === "base" && second.kind === "extra") ||
      (second.kind === "base" && first.kind === "extra")) return first.title;
}
function defaultGame(cards: Card[]) {
  const preferred = cards.filter(c => c.items.some(i => i.entry.partView?.preferred));
  const primary = cards.filter(c => c.game.primaryChosen);
  if (preferred.length) return preferred.length === 1 ? preferred[0].game.id : undefined;
  if (primary.length) return primary.length === 1 ? primary[0].game.id : undefined;
  if (cards.some(c => c.game.primaryMissing)) return;
  const choices = playableChoices(cards.map(c => c.game), cards.flatMap(c => c.items.map(i => i.entry)));
  return (choices.recommended ?? choices.rows[0])?.game.id;
}

// A search can return several unrelated threads even when two installations
// declare the same title. Only the packages themselves can establish this pair.
type LocalPackage = {card: Card; directory: string; name: string; edition: string};
const explicitEdition = /\s+((?:Deluxe|Definitive|Extended|Gold|Collector['’]s)(?: Edition)?|Director['’]s Cut)$/i;
function declaredPackage(card: Card): LocalPackage | undefined {
  const [item] = card.items;
  if (card.items.length !== 1 || !item.declared || !item.entry.available ||
      !item.entry.launcher || item.entry.f95Reason?.startsWith("conflicting_")) return;
  const title = item.entry.detectedTitle?.trim();
  if (!title) return;
  const edition = explicitEdition.exec(title);
  const name = edition ? title.slice(0,edition.index) : title;
  const base = key(name);
  if (base.length < 8 || !permitted(base) || /\d$/.test(base) || key(item.rawExe) !== base ||
      !key(item.folders[0]).startsWith(key(title))) return;
  // A nested extraction is fine if it repeats the package name. Compare
  // the entire path through the parent, including the storage root.
  const depth = item.folders.findIndex((folder,i) => i > 0 && i <= 2 && key(folder) === base);
  if (depth < 1 || (depth === 2 && !key(item.folders[1]).startsWith(base))) return;
  const directory = normalized(readablePath(item.entry.path)).split(/[\\/]/).slice(0,-depth).join("/");
  return {card, directory, name, edition: edition?.[1] ?? ""};
}

function consistentPackages(pair: LocalPackage[]) {
  const threads: (string | undefined)[] = [], creators: (string | undefined)[] = [], vndb: string[] = [];
  for (const {name,card} of pair) {
    const {game} = card, {entry} = card.items[0];
    const names = [key(name),key(entry.detectedTitle)];
    if ([game.title,game.storedTitle,game.displayTitle,game.identity?.title,entry.f95Work?.title]
        .some(title => title && !names.includes(key(title)))) return false;
    creators.push(game.identity?.creator,entry.packageCreator,entry.f95Work?.creator);
    threads.push(game.identity?.id,entry.f95Work?.id,...(game.accountThreads || []));
    for (const source of game.providers || []) {
      if (source.provider.toUpperCase() === "F95") threads.push(source.id);
      if (source.provider.toUpperCase() === "VNDB") vndb.push(source.id);
    }
  }
  return distinct(threads).size <= 1 && distinct(vndb).size <= 1 && distinct(creators).size <= 1;
}

function localPackagePair(pair: LocalPackage[], families: Map<string,Family>) {
  if (pair.length !== 2 || pair.some(p => families.has(p.card.game.id))) return;
  const base = pair.find(p => !p.edition);
  if (!base || key(pair[0].name) !== key(pair[1].name)) return;
  const games = pair.map(p => p.card.game);
  const copies = pair.map(p => p.card.items[0].entry);
  const alternate = pair.some(p => p.edition);
  if (!alternate && !copies.some(e => e.f95Reason === "competing_threads")) return;
  if (!alternate && (!copies[0].details?.engine || copies[0].details.engine !== copies[1].details?.engine)) return;
  if (physicalCount(copies) !== 2 || !consistentPackages(pair)) return;
  const family: Family = {
    id:"package:"+games.map(g => g.id).sort().join("|"), games, title:displayName(base.card.game),
    grouped:true, suggested:true, reason:"Shared folder, declared titles and launchers",
    preferred:defaultGame(pair.map(p => p.card)),
  };
  for (const game of games) families.set(game.id, family);
}

// A number on a folder can be an update. Only join separately titled
// sequels when the full declaration, executable AND immediate folder
// repeat the same long work name and number. Keep each catalog work intact.
function declaredSequence(item: Evidence) {
  const {entry, rawExe, folders} = item;
  const title = entry.detectedTitle?.trim();
  if (!title || !item.declared || !entry.available || !entry.launcher || item.label || item.flavor ||
      entry.f95SameTitle || entry.f95Reason?.startsWith("conflicting_") || entry.f95Reason === "competing_threads") return;
  const match = /^([\p{L}][\p{L}'’.-]*(?:\s+[\p{L}][\p{L}'’.-]*)+?)(?:\s+([2-9]))?$/u.exec(title);
  if (!match || key(match[1]).length < 12 || key(rawExe) !== key(title)) return;
  const folder = folders[0]?.replace(/[-_. ](?:pc|win(?:32|64)?|windows)$/i, "");
  if (!folder) return;
  // A suffix is a build only if it is dotted and independently present.
  const build = /[ _-]v?(\d+(?:\.\d+)+[a-z]?)$/i.exec(folder);
  if (build && normalized(build[1]) !== normalized(entry.version || "").replace(/^v/, "")) return;
  if (key(build ? folder.slice(0,build.index) : folder) !== key(title)) return;
  return { base: normalized(match[1]), title:match[1], part:Number(match[2] || 1) };
}

function groupNumberedWorks(cards:Card[], families:Map<string,Family>) {
  const parts = cards.map(c => declaredSequence(c.items[0])!);
  const numbers = new Set(parts.map(v => v.part));
  if (cards.length < 2 || numbers.size < 2 || numbers.size !== Math.max(...numbers) ||
      !numbers.has(1) || cards.some(c => families.has(c.game.id) || !c.game.engine) ||
      !compatible(cards)) return;
  const games = cards.map(c => c.game);
  // Different IDs are normal for sequels. A credit conflict or a listing
  // contradicting the declared work is still a veto, never grouping proof.
  if (cards.some(c => c.game.identity?.title && key(c.game.identity.title) !== key(c.items[0].entry.detectedTitle)) ||
      distinct(cards.flatMap(c=>[c.game.identity?.creator,c.items[0].entry.packageCreator])).size>1 ||
      physicalCount(cards.map(c => c.items[0].entry)) !== cards.length) return;
  const first = parts.find(v => v.part === 1)!;
  const family:Family = {id:"sequence:"+games.map(g=>g.id).sort().join("|"),games,
    grouped:true, suggested:true, title:first.title, preferred:defaultGame(cards),
    reason:"Numbered game titles, folders and launchers"};
  for (const game of games) families.set(game.id,family);
}

// A first scan can leave a launcher-named row behind when a later scan reads
// the package title. These are two *records* of one installation, not two
// releases. Do not infer a move or a relationship from similar paths.
function groupEarlierRecords(games: Media[], index: Map<string,Entry>, families: Map<string,Family>) {
  const possible = new Map<string,{old:Entry; live?:Entry; ambiguous?:boolean}>();
  for (const e of index.values()) {
    if (e.available || !e.launcher) continue;
    const pair = possible.get(e.launcher);
    if (pair) pair.ambiguous = true;
    else possible.set(e.launcher,{old:e});
  }
  if (!possible.size) return;
  for (const e of index.values()) {
    if (!e.available || !e.launcher) continue;
    const pair = possible.get(e.launcher);
    if (!pair) continue;
    if (pair.live) pair.ambiguous = true;
    else pair.live = e;
  }
  const byId = new Map(games.map(m => [m.id,m]));
  const eligible = (game:Media, copy:Entry) => game.installations.length === 1 && game.installations[0] === copy.id &&
    !families.has(game.id) && !game.primaryMissing && !game.primaryChosen &&
    !game.identity?.separated && game.identity?.grouped == null && game.identity?.state !== "conflict" &&
    game.identity?.titleSource !== "user" && !copy.partView && !copy.embeddedIn && !copy.storageUnavailable &&
    !copy.canUnlink && copy.details?.versionConfidence !== "manual";
  for (const {old,live,ambiguous} of possible.values()) {
    if (ambiguous || !live?.packageTitleDeclared || !live.launchIdentity || old.packageTitleDeclared ||
        !old.path || !old.root || old.root !== live.root || old.path !== live.path ||
        (old.launchIdentity && old.launchIdentity !== live.launchIdentity) ||
        (old.version && old.version !== live.version) || old.f95Work || old.f95Candidates?.length) continue;
    const prior = byId.get(old.media), current = byId.get(live.media);
    if (!current?.installed || !prior || prior.installed || prior.installState !== "unavailable" ||
        !eligible(current,live) || !eligible(prior,old)) continue;
    if (prior.accountTracked || prior.accountEntity || prior.accountTracking || prior.accountThreads?.length ||
        prior.providers?.length || prior.importedSources?.length || prior.identity?.id || prior.catalog ||
        prior.accountProviders?.length || prior.pendingEdits?.length || prior.localDraft || prior.details ||
        prior.statusChosen || prior.rating != null || prior.localRating != null || prior.accountRating != null ||
        prior.followed || prior.lastPlayed || prior.seconds || prior.hasHistory || prior.playedVersion ||
        prior.historical?.length || prior.historicalSnapshots?.length || (prior.savesFound && !current.savesFound)) continue;
    const stem = exeName(old), name = key(stem);
    if (!permitted(name) || prior.title !== stem || old.detectedTitle !== stem || displayName(prior) !== stem ||
        (old.details?.titleSource && old.details.titleSource !== "launcher stem")) continue;
    const declared = words(live.detectedTitle.split(/[[(]/,1)[0]);
    const initials = (text:string) => key(text.split(/\s+/).map(w => w[0]).join(""));
    if (key(declared) !== name && (name.length < 5 ||
        (initials(declared) !== name && initials(declared.replace(/\band\b/gi," ")) !== name))) continue;
    const pair:Family = {
      id:"record:"+live.id, games:[current,prior], grouped:true, suggested:false,
      title:displayName(current), reason:"Same installation folder and launcher",
      preferred:current.id, earlierRecord:prior.id,
    };
    families.set(current.id,pair);
    families.set(prior.id,pair);
  }
}

export function releaseFamilies(games: Media[], entries: Entry[] = []) {
  const index = new Map(entries.map(e => [e.id,e]));
  const candidates = new Map<string, Card[]>(), directoryNames = new Map<string,string>();
  const byGame = new Map<string, Family>();
  const companions = new Map<string,Card[]>();
  const sequences = new Map<string,Card[]>();
  const packagesByFolder = new Map<string,LocalPackage[]>();
  function add(id: string, card: Card) {
    const items = candidates.get(id);
    if (!items) candidates.set(id, [card]);
    else if (items.at(-1) !== card) items.push(card);
  }
  for (const game of games) {
    const copies = installationsFor(game, index);
    const settings = distinct(copies.map(c => c.partView?.family ?? undefined));
    const current:Card = {game,items:copies.filter(c => c.available || c.storageUnavailable || c.partView?.family).map(packageInfo)};
    const i = game.identity;
    const confirmed = distinct([...(game.accountThreads || []), i?.confirmed ? i.id : undefined]);
    if (i?.state !== "conflict" && confirmed.size === 1) {
      const thread = [...confirmed][0];
      if (/^[1-9]\d{0,14}$/.test(thread)) add("confirmed:" + thread, current);
    }
    if (!game.installed && !settings.size && !copies.some(c => c.storageUnavailable)) continue;
    if (settings.has("separate") || settings.size > 1) continue;
    const family = [...settings][0];
    if (family) { add("manual:" + family, current); continue; }
    if (i?.separated || i?.state === "conflict") continue;
    if (i?.id && /^[1-9]\d{0,14}$/.test(i.id) && !(i.state === "suggestion" && game.accountProviders?.length))
      add("thread:" + i.id, current);
    if (i?.grouped === false || i?.titleSource === "user") continue;
    const local = copies.length === 1 && declaredPackage(current);
    if (local) {
      const siblings = packagesByFolder.get(local.directory) ?? [];
      siblings.push(local);
      packagesByFolder.set(local.directory,siblings);
    }
    if (current.items.some(c => c.entry.f95Reason === "competing_threads")) continue;
    if (current.items.length === 1 && !current.items[0].entry.f95Reason?.startsWith("conflicting_")) {
      const sequence = copies.length === 1 && declaredSequence(current.items[0]);
      if (sequence) {
        const related = sequences.get(sequence.base) ?? [];
        related.push(current);
        sequences.set(sequence.base,related);
      }
      const hint = seriesHint(current.items[0]);
      if (hint) {
        const siblings = companions.get(hint.directory) ?? [];
        siblings.push(current);
        companions.set(hint.directory,siblings);
      }
    }
    for (const item of current.items) {
      if (item.entry.launcher && item.entry.launchIdentity) add("file:" + item.entry.launchIdentity, current);
      if (!item.entry.launcher) continue;
      if (permitted(item.exe.base) && permitted(item.title.base) && (item.declared || item.folderMatches))
        add("product:" + item.title.base + "|" + (item.abbreviated ? item.title.base : item.exe.base), current);
      if (item.port) add("port:" + item.port,current);
      else if (item.declared && item.folderMatches && item.title.base === item.exe.base && item.title.base.length >= 10)
        add("port:" + item.title.base,current);
      const parent = seriesFolder(item);
      if (parent) {
        const id = "folder:" + key(parent);
        directoryNames.set(id,parent);
        add(id,current);
      }
    }
  }

  // Do not chain pairwise guesses. Every member must support the same
  // grouping key. Explicit choices outrank automatic presentations.
  const priority = (id: string, cards:Card[]) => id.startsWith("confirmed:") ? 6 : id.startsWith("manual:") ? 5 :
    id.startsWith("thread:") && cards.some(c => c.game.identity?.grouped != null) ? 4 :
    id.startsWith("thread:") ? 3 : id.startsWith("file:") ? 2 : id.startsWith("folder:") ? 1 : 0;
  const groups = [...candidates.entries()].filter(([,v]) => v.length > 1);
  const proposals:Family[] = [];
  groups.sort(([id,a], [other,b]) =>
    Number(other.startsWith("confirmed:")) - Number(id.startsWith("confirmed:")) ||
    Number(priority(other,b) >= 4) - Number(priority(id,a) >= 4) ||
    b.length - a.length || priority(other,b) - priority(id,a) || natural.compare(id,other));
  for (const [id, cards] of groups) {
    if (cards.some(c => byGame.has(c.game.id))) continue;
    const manual = id.startsWith("manual:");
    const confirmedThread = id.startsWith("confirmed:");
    const thread = confirmedThread ? id.slice(10) : id.startsWith("thread:") ? id.slice(7) : undefined;
    const port = id.startsWith("port:") ? id.slice(5) : undefined;
    if (port && (!cards.some(c => c.items.some(i => i.port === port)) ||
        !cards.some(c => c.items.some(i => i.title.base === port && i.exe.base === port)))) continue;
    const games = cards.map(c => c.game);
    const names = distinct(games.map(g => g.identity?.title));
    const creators = distinct(games.map(g => g.identity?.creator));
    const threads = distinct(games.map(g => g.identity?.id));
    const suggested = !confirmedThread && games.some(g => !g.identity?.confirmed);
    const folder = directoryNames.get(id);
    const source = confirmedThread ? games.find(g => g.accountThreads?.includes(thread!)) : undefined;
    const title = source?.identity?.title || source?.title ||
      (names.size === 1 ? games.find(g => g.identity?.title)?.identity?.title : undefined);
    const choice = thread ? games.find(g => g.identity?.grouped != null)?.identity?.grouped : undefined;
    let grouped = true;
    if (!manual && !confirmedThread) {
      if (!compatible(cards,thread,port)) continue;
      if (thread) {
        if (names.size > 1) continue;
        const supported = !!title && (!suggested || (creators.size === 1 &&
          cards.every(c => corroborates(c, key(title)))));
        grouped = choice ?? (supported && !games.some(g => g.identity?.titleSource === "user"));
      } else {
        const namedParts = cards.some(c => c.items.some(e => e.label));
        if (threads.size > 1 && (!namedParts || creators.size !== 1)) continue;
        if (names.size > 1 && !namedParts && !folder) continue;
      }
    }
    const preferred = defaultGame(cards);
    const first = games.find(g => g.id === preferred) ?? games[0];
    const reason = manual ? "Grouped by you" : thread ? "Shared F95 listing" :
      folder ? "Series folder and launchers" : port ? "Expanded package name and launcher initials" :
        id.startsWith("file:") ? "Same launcher file" : "Matching game and launcher names";
    const family:Family = { id, games, suggested, grouped, reason, thread, confirmedThread,
      title: manual || !grouped ? displayName(first) : title ||
        (folder && key(folder) !== key(displayName(first)) ? folder : displayName(first)), personal: manual, preferred };
    // An uncorroborated thread proposal must not suppress stronger local
    // evidence. Preserve explicit separation and custom titles.
    if (!grouped && choice == null) proposals.push(family);
    else for (const game of games) byGame.set(game.id, family);
  }
  for (const family of proposals)
    if (!family.games.some(g => byGame.has(g.id)))
      for (const game of family.games) byGame.set(game.id,family);
  // These narrow relationships cannot override an earlier proposal, user
  // separation, competing identity or distinct provider records.
  for (const cards of companions.values()) {
    if (cards.length !== 2 || cards.some(c => byGame.has(c.game.id)) || !compatible(cards)) continue;
    const games = cards.map(c => c.game);
    const ids = distinct(games.flatMap(g => [g.identity?.id,...(g.accountThreads || []),
      ...(g.providers || []).filter(p=>p.provider.toUpperCase()==="F95").map(p=>p.id)]));
    for (const card of cards) {
      const thread = card.items[0].entry.f95Work?.id;
      if (thread) ids.add(normalized(thread));
    }
    if (ids.size > 1 || distinct(cards.flatMap(c => [c.game.identity?.creator,c.items[0].entry.packageCreator])).size > 1) continue;
    const parent = companionParts(cards.flatMap(c=>c.items));
    if (!parent) continue;
    const title = games.map(game => displayName(game).replace(/\s*[-–—:]\s*(?:Origins|After Story|Interlude)$/i,""))
      .find(name => key(name) === key(parent) && /\s/.test(name)) || parent;
    const pair: Family = {
      id:"series:"+games.map(g=>g.id).sort().join("|"), games, title,
      grouped:true, suggested:true, reason:"Series folder, part names and launchers", preferred:defaultGame(cards),
    };
    for (const game of games) byGame.set(game.id,pair);
  }
  for (const pair of packagesByFolder.values()) localPackagePair(pair,byGame);
  for (const cards of sequences.values()) if (cards.length > 1) groupNumberedWorks(cards,byGame);
  groupEarlierRecords(games,index,byGame);
  return byGame;
}

// Counts, edits and matching still refer to individual account records.
// Never select an off-filter representative, even when it is preferred.
export function groupResults(results: Media[], families: Map<string, Family>, separate: boolean) {
  const shown: Media[] = [], groups = new Map<string, Media[]>(), stacks = new Map<string, Media[]>();
  for (const game of results) {
    const family = families.get(game.id);
    if (separate || !family?.grouped) { shown.push(game); continue; }
    const prior = groups.get(family.id);
    if (!prior) { shown.push(game); groups.set(family.id,[game]); }
    else prior.push(game);
  }
  shown.forEach((game, i) => {
    const family = families.get(game.id);
    const stack = family && groups.get(family.id);
    if (!stack || stack.length < 2) return;
    const representative = stack.find(g => g.id === family?.preferred) ?? game;
    shown[i] = representative;
    stacks.set(representative.id, stack);
  });
  return {shown,stacks};
}

type Branch = Evidence & {
  game: Media;
  part: string;
  partKey: string;
  role: string;
  label: string;
  preferred: boolean;
  sameFile: boolean;
};
function versionOf(entry: Entry) {
  const details = entry.details;
  if (details?.versionConfidence !== "verified" && details?.versionConfidence !== "manual" &&
      !(details?.versionConfidence == null && details?.versionSource === "literal config.version")) return;
  const match = /^v?(\d+(?:\.\d+)+)([a-z])?$/.exec(entry.version || "");
  if (!match) return;
  const fields = match[1].split(".");
  const digits = fields.map(Number);
  if (digits.some(n => !Number.isSafeInteger(n) || n > 4294967295)) return;
  while (digits.length > 2 && digits.at(-1) === 0) digits.pop();
  return { digits, fields, letter: match[2] };
}
export function compareBuilds(left: Branch, right: Branch) {
  if (left.entry.details?.engine !== right.entry.details?.engine ||
      left.partKey !== right.partKey || left.exe.base !== right.exe.base ||
      normalized(left.flavor) !== normalized(right.flavor) ||
      !left.entry.launcher || !right.entry.launcher) return;
  const a = versionOf(left.entry), b = versionOf(right.entry);
  if (!a || !b || !!a.letter !== !!b.letter) return;
  for (let i = 0; i < Math.max(a.digits.length,b.digits.length); i++) {
    if ((/^0\d/.test(a.fields[i] || "") || /^0\d/.test(b.fields[i] || "")) &&
        a.fields[i]?.length !== b.fields[i]?.length) return;
    const diff = (a.digits[i] ?? -1) - (b.digits[i] ?? -1);
    if (diff) return diff;
  }
  return a.letter ? a.letter.localeCompare(b.letter) : 0;
}

function numberedSeries(item: Evidence) {
  const folder = seriesFolder(item);
  if (!folder) return "";
  const prefix = key(folder);
  const suffix = titleInFolder(item.exe.base,prefix).slice(prefix.length);
  const full = key(item.folders[0]);
  const sequel = /^([1-9]\d?|iii|ii|iv)/i.exec(suffix)?.[1] ||
    (full.startsWith(prefix) && /^([1-9]\d?)$/.exec(full.slice(prefix.length))?.[1]);
  return sequel ? "Part " + sequel.toUpperCase() : "";
}
function branchOrder(item: Branch) {
  return item.part === "Prologue" ? -1 : !item.part ? 0 : item.part === "Epilogue" ? 2 : 1;
}
function readablePath(path: string) {
  return path.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
}

// Use the real installation ID even when a page is protected by independent
// tracking history. A display group never becomes a launch or storage target.
export function playableChoices(games: Media[], entries: Entry[]) {
  const index = new Map(entries.map(e => [e.id,e]));
  const named = entries.length === 2 && companionParts(entries.map(packageInfo));
  const sequence = new Map<string,number>();
  if (games.length > 1 && !named) {
    const available = entries.filter(e => e.available && !e.embeddedIn);
    const numbered = available.map(e => declaredSequence(packageInfo(e)));
    if (numbered.some(n => n?.part === 1) && numbered.every(n => n && n.base === numbered[0]?.base)) {
      available.forEach((e,i) => sequence.set(e.id,numbered[i]!.part));
    }
  }
  const manualSeries = games.length > 1 && entries.some(e => e.partView?.family && e.partView.family !== "separate") &&
    distinct(entries.map(e => packageInfo(e).title.base)).size > 1 &&
    distinct(entries.map(e => packageInfo(e).exe.base)).size > 1;
  const items: Branch[] = games.flatMap(game =>
    installationsFor(game,index).filter(e => e.available).map(entry => {
      const item = packageInfo(entry);
      const sequel = sequence.get(entry.id);
      const number = named ? seriesHint(item)?.label :
        sequel && sequel > 1 ? "Part " + sequel : numberedSeries(item);
      const detected = [number, item.label].filter(Boolean).join(" · ") ||
        (manualSeries ? entry.detectedTitle || displayName(game) : "");
      const independent = entry.partView?.role === "independent";
      const part = entry.partView?.label || detected || (independent ? item.rawExe || entry.detectedTitle : "");
      // Relabelling a chapter must never make another chapter its update.
      return {...item, game, part, partKey: independent ? "installation:" + entry.id : key(detected), role:"", label:"", sameFile:false,
        preferred: !!entry.partView?.preferred};
    }));
  items.sort((a,b) => branchOrder(a) - branchOrder(b) ||
    natural.compare(a.part, b.part) || natural.compare(a.entry.path,b.entry.path) ||
    natural.compare(a.entry.id,b.entry.id));
  const seen = new Map<string,Branch>();
  const launchKey = launchKeys(items.map(item => item.entry));
  const parts = new Map<string,Branch[]>();
  for (const item of items) {
    const identity = launchKey(item.entry);
    const first = seen.get(identity);
    if (first) {
      item.sameFile = true;
      item.role = "Same launcher, another record";
      item.partKey = first.partKey;
      continue;
    }
    seen.set(identity,item);
    const copies = parts.get(item.partKey) || [];
    copies.push(item);
    parts.set(item.partKey,copies);
  }
  const preferred = items.filter(item => item.preferred);
  const primaries = items.filter(i => i.game.primaryChosen && i.game.active === i.entry.id);
  const missing = games.some(g => g.primaryMissing) ||
    entries.some(e => !e.available && (e.partView?.preferred || games.some(g => g.primaryChosen && g.active === e.id)));
  let recommended: Branch | undefined;
  if (preferred.length === 1) recommended = preferred[0];
  else if (!preferred.length && !missing && primaries.length === 1) recommended = primaries[0];
  const mayChoose = !missing && !preferred.length && !primaries.length;
  for (const copies of parts.values()) {
    const latest = copies.length > 1 ? copies.find(a => copies.every(b => a === b || (compareBuilds(a,b) ?? 0) > 0)) : undefined;
    if (mayChoose && parts.size === 1 && (latest || copies.length === 1) && (latest || copies[0]).entry.launcher)
      recommended = latest || copies[0];
    for (const item of copies) {
      const role = item.entry.partView?.role;
      if (role === "independent") item.role = "Independent executable";
      else if (role === "update") item.role = "Update";
      else if (role === "duplicate") item.role = "Duplicate";
      else if (item === latest) item.role = "Newer local build";
      else if (latest) item.role = "Earlier build";
      else if (copies.some(other => item !== other && !!item.entry.version && item.entry.version === other.entry.version &&
              item.exe.base === other.exe.base && item.flavor === other.flavor)) item.role = "Same version, different copy";
      else if (copies.length > 1) item.role = "Alternative build";
      else if (parts.size > 1) item.role = item.part ? "Separate part" : "Main game";
    }
  }
  const differentTitles = distinct(games.map(displayName)).size > 1;
  const labels = releaseLabels(items.map(item => {
    const {entry,part} = item;
    const edition = entries.length > 1 && item.declared && explicitEdition.exec(entry.detectedTitle)?.[1];
    const name = part || (parts.size > 1 ? "Main game" : edition ||
      (differentTitles && !entry.version ? displayName(item.game) : ""));
    const version = entry.version || "Unknown version";
    const repeatsPart = name.includes(" · ") && key(name.split(" · ").at(-1)) === key(version);
    const samePart = !!name && !entry.partView?.label && !name.includes("–") && reading(version).label === name;
    const text = samePart ? version : repeatsPart || (name.includes("–") && key(name) === key(version)) ? name :
      name && key(name) !== key(version) ? name + " · " + version : version;
    return {id:entry.id, label:item.renderer ? item.renderer + " · " + text : text,
      path:readablePath(entry.path)};
  }));
  for (const item of items) item.label = labels.get(item.entry.id)!;
  return {rows:items, recommended, parts:parts.size, copies:seen.size,
    playableParts:[...parts.values()].filter(group => group.some(item => !!item.entry.launcher)).length};
}
export type PartChoice = NonNullable<Entry["partView"]>;
export function partEdit(entry: Entry, changes: Partial<PartChoice>) {
  const view = {family:null, label:null, preferred:false, ...entry.partView, ...changes};
  return {installation: entry.id, media: entry.media, before:entry.partView ?? null,
    after: view.family || view.preferred || view.label || view.role ? view : null};
}
