// Read-only audit over trusted Desktop source and offline profile snapshots.
// node tools/audit-library-state.mjs --earlier <old-checkout> --before <summary.json>
//   --before-db <snapshot> --after <summary.json> --after-db <snapshot>
//   [--presentation <new-display-summary.json>]
//   [--details <new-private-file.json>] [--aggregate <new-summary-file.json>]
// Uses Python 3's SQLite immutable mode. It never opens game folders or a running profile.
// Keep --details outside source control. Aggregate counts go to stdout by default.
import { buildSync } from "esbuild";
import { parseArgs, isDeepStrictEqual } from "node:util";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";


const cwd = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const required = ["earlier", "before", "before-db", "after", "after-db"];
const { values: args } = parseArgs({ options: Object.fromEntries(
  [...required, "aggregate", "details", "python", "presentation"].map(k => [k, {type: "string"}])) });
for (const name of required) if (!args[name]) throw Error("Required argument --" + name);
const read = path => readFileSync(path, "utf8").replace(/^\uFEFF/, "").replaceAll("\r", "");
const collect = (items, key) => Object.fromEntries(items.map(item => [item.id || "all", key(item)]));
const count = (items, test) => items.filter(test).length;
const unique = items => new Set(items.filter(Boolean)).size;
const frequency = (items, by) => {
  const result = new Map();
  for (const item of items) {
    const key = by(item) || "missing";
    result.set(key, (result.get(key) ?? 0) + 1);
  }
  return Object.fromEntries([...result].sort(([a], [b]) => a.localeCompare(b)));
};
function segment(text, start, end) {
  const a = text.indexOf(start), b = text.indexOf(end, a + start.length);
  if (a < 0 || b < 0) throw Error("UI changed, check audit extraction around " + start);
  return text.slice(a, b);
}

// Build the real setup predicates, including the actual reactive filters and
// grouping for each option. Leave out lifecycle, IPC, store and DOM handlers.
function frontend(root) {
  const source = resolve(root, "src");
  const vue = read(resolve(source, "LibraryBrowser.vue"));
  const library = read(resolve(source, "library.ts"));
  const head = segment(vue, "import {", "const props =")
    .replace(/^import [^\n]+ from "(?:vue|@tauri-apps\/api\/core|\.\/library|[^"]+\.vue)";$/gm, "");
  const helpers = segment(library, "export const displayPath =", "let sessionGeneration");
  const filters = segment(vue, "const menu =", "const stackSize =");
  const modern = filters.includes("const byGame =");
  const contents = [
    head, helpers, 'import { computed, ref, shallowRef } from "vue";',
    'export * as work from "./workFamilies";',
    'export * as diagnostics from "./pageDiagnostics";',
    'export function run(db, expand) {',
    'const mode = ref("grid"), watch=()=>{}, reset=()=>{}, localStorage={getItem:()=>null};',
    filters, 'showEach.value=expand;',
    'const rows=shown.value, stacks=grouped.value.stacks, header=summary.value;',
    'const options=choices.value.map(o=>{ quick.value=o.id; return {id:o.id, label:o.label,',
    '  displayed:shown.value.length, pages:o.games.length,',
    modern ? '  counter:counts.value.get(o.id)' : '  counter:o.games.length',
    '}}); quick.value="";',
    'const facets = (list, field) => list.value.map(({id, label, count}) => {',
    '  field.value=id; const displayed=shown.value.length; field.value="";',
    '  return {id,label,count,displayed}; });',
    'const sourceFacet=facets(sourcesAvailable,source), f95=facets(lookupsAvailable,lookup), vn=facets(vndbAvailable,vndb);',
    'return {rows,stacks,header,options,sources:sourceFacet,f95,vn,families:families.value,',
    modern ? 'details: facets(detailsAvailable,pageDetail), byPage:byPage.value,byGame:byGame.value,' : '',
    '}; }',
  ].join("\n");
  const code = buildSync({
    stdin: { contents, loader: "ts", resolveDir: source, sourcefile: "audit.ts" },
    write: false, platform: "node", format: "cjs", bundle: true, external: ["vue"],
  }).outputFiles[0].text;
  const mod = {exports: {}};
  new Function("module", "exports", "require", code)(mod, mod.exports, createRequire(import.meta.url));
  return mod.exports;
}

function measure(ui, projection) {
  const db = {...projection, account: true, syncFailed: false};
  const compact = ui.run(db, false), expanded = ui.run(db, true);
  const facets = options => collect(options, o => o.count);
  const inspect = sample => ({
    quick: collect(sample.options, o => o.displayed),
    countersDifferentFromShown: sample.options.filter(o=>o.counter!==o.displayed).map(o => [o.id || "all", o.counter, o.displayed]),
    header: sample.header,
    diagnostics: facets(sample.details ?? []),
    source: facets(sample.sources), f95Lookup: facets(sample.f95), vndbLookup: facets(sample.vn),
    facetCountersDifferentFromShown: [sample.details ?? [], sample.sources, sample.f95, sample.vn]
      .flatMap(options => options.filter(o => o.id && o.count !== o.displayed).map(o => [o.label,o.count,o.displayed])),
  });
  return { compact, expanded, result: { cards: inspect(compact), pages: inspect(expanded) } };
}


// Never send game paths, ratings, notes or credentials across the SQLite boundary.
// An immutable snapshot is mandatory so opening a backup cannot create WAL files.
const inspectSqlite = String.raw`
import sys, sqlite3, json, pathlib
base = pathlib.Path(sys.argv[1]).resolve(strict=True)
def connect(name):
    path=base / (name+'.sqlite3')
    if not path.is_file() or path.resolve().parent != base:
        raise ValueError('Missing offline backup for '+name)
    for suffix in ('-journal','-wal'):
        journal=pathlib.Path(str(path)+suffix)
        if journal.exists() and journal.stat().st_size:
            raise ValueError('Supply SQLite backup snapshots with no pending journal')
    db=sqlite3.connect(path.as_uri()+'?mode=ro&immutable=1',uri=True)
    db.execute('PRAGMA query_only=ON')
    return db
lib,art,cache = map(connect,('library','page-thumbnails','f95-catalogue'))
def one(sql, db=lib):
    return db.execute(sql).fetchone()[0]
tables={r[0] for r in lib.execute("SELECT name FROM sqlite_master WHERE type='table'")}
stats={t:one('SELECT count(*) FROM '+t) if t in tables else 0 for t in
       ('media','installation','historical_save','save_location','desktop_account_media','desktop_enrollment',
        'desktop_title','desktop_family_view','desktop_part_view','f95_confirmation','grouping','f95_cache_action')}
stats.update({
  'installed':one("SELECT count(*) FROM installation WHERE available=1"),
  'availableDistinctFolders':one("SELECT count(DISTINCT path COLLATE NOCASE) FROM installation WHERE available=1"),
  'installationMedia':one('SELECT count(DISTINCT media_id) FROM installation'),
  'distinctSaveLocations':one('SELECT count(DISTINCT path COLLATE NOCASE) FROM save_location'),
  'installationsWithSaveMappings':one('SELECT count(DISTINCT installation) FROM save_location'),
  'unavailableWithSaveMappings':one('SELECT count(DISTINCT s.installation) FROM save_location s JOIN installation i ON i.id=s.installation WHERE i.available=0'),
  'unmappedSaveLocations':one('SELECT count(*) FROM save_location s LEFT JOIN installation i ON i.id=s.installation WHERE i.id IS NULL'),
  'activeTracking':one("SELECT count(*) FROM companion_change WHERE kind='tracking' AND value!='null'"),
  'distinctTrackingPages':one("SELECT count(DISTINCT json_extract(value,'$.media.id')) FROM companion_change WHERE kind='tracking' AND value!='null'"),
  'confirmedDistinctThreads':one("SELECT count(DISTINCT json_extract(thread,'$.id')) FROM f95_confirmation"),
  'previewWithData':one('SELECT count(*) FROM preview WHERE length(data)>0',art),
  'f95WithData':one('SELECT count(*) FROM f95_thumbnail WHERE length(data)>0'),
  'localWithData':one('SELECT count(*) FROM local_thumbnail WHERE length(data)>0'),
  'listings':one('SELECT count(*) FROM listing',cache)
})
if one("SELECT count(*) FROM (SELECT DISTINCT origin,account FROM companion_change WHERE kind='tracking' AND value!='null')")>1:
    raise ValueError('Audit a single isolated account backup')
pages={}
for media,page,title,stage,providers,refs in lib.execute("""
 SELECT d.media,d.entity,json_extract(c.value,'$.media.title'),json_extract(c.value,'$.media.workState'),
        json_extract(c.value,'$.verifiedProviders'),json_extract(c.value,'$.media.externalRefs')
 FROM desktop_account_media d LEFT JOIN companion_change c ON c.kind='tracking' AND c.value!='null'
 AND d.entity=json_extract(c.value,'$.media.id')"""):
    evidence=json.loads(refs or '[]')
    pages[media]={'page':page,'title':title,'state':stage,'providers':json.loads(providers or '[]'),
                  'f95':[str(v['externalId']) for v in evidence if v.get('domain')=='GAME' and v.get('provider')=='F95']}
installations={}
for iid,mid,available,embedded,confirmed,package,src,version,eligible,active in lib.execute("""
 SELECT i.id,i.media_id,i.available,e.installation IS NOT NULL,json_extract(c.thread,'$.id'),
        CASE WHEN length(t.data)>0 AND json_valid(t.revision) AND json_array_length(t.revision)=5 AND
           json_extract(t.revision,'$[0]')='1' AND json_extract(t.revision,'$[1]')=i.path
           AND json_extract(t.revision,'$[2]')=i.root AND json_extract(t.revision,'$[4]')=coalesce(json_extract(o.details,'$.fingerprint'),'')
           AND (length(json_extract(o.details,'$.fingerprint'))>0 OR json_extract(t.revision,'$[3]')=coalesce(s.scanned,'')) THEN t.source END,
        json_extract(o.details,'$.titleSource'),json_extract(o.details,'$.versionSource'),
        r.installation IS NULL AND i.root IS NOT NULL AND o.installation IS NOT NULL,a.installation=i.id
 FROM installation i LEFT JOIN embedded_copy e ON i.id=e.installation LEFT JOIN f95_confirmation c ON i.id=c.installation
 LEFT JOIN observation o ON i.id=o.installation LEFT JOIN removed_installation r ON r.installation=i.id
 LEFT JOIN scan_state s ON s.path=i.root LEFT JOIN active_installation a ON a.media=i.media_id
 LEFT JOIN local_thumbnail t ON i.id=t.installation ORDER BY i.media_id,(a.installation=i.id) DESC,i.path"""):
    installations[iid]={'media':mid,'available':bool(available),'embedded':bool(embedded),'confirmation':confirmed,
                         'package':package,'titleSource':src,'versionSource':version,'eligible':bool(eligible)}
limited={}
for installation,decision in lib.execute("SELECT installation,decision FROM f95_lookup"):
    d=json.loads(decision)
    if d.get('reason')=='search_limited' and not d.get('thread') and not d.get('failure') and any(q.get('limited') for q in d.get('queries',[])):
        limited[installation]=d.get('candidates',[])
print(json.dumps(dict(counts=stats,pages=pages,installations=installations,limited=limited,
 chosen=[m for m, in lib.execute("SELECT media FROM artwork WHERE length(data)>0")],
 pageArt=dict(art.execute("SELECT page,source FROM preview WHERE length(data)>0")),
 f95Art=[i for i, in lib.execute("SELECT thread FROM f95_thumbnail WHERE length(data)>0")],
 listing={i:{'title':t,'creator':c,'version':v} for i,t,c,v in cache.execute("""
 SELECT thread,title,json_extract(metadata,'$.creator'),json_extract(metadata,'$.version') FROM listing""")})))
`;
function sqlite(dir) {
  const result = spawnSync(args.python ?? "python", ["-I","-B","-c",inspectSqlite,resolve(dir)], {
    maxBuffer: 32*1024*1024, windowsHide:true, encoding:"utf8",
  });
  if (result.status !== 0) throw result.error ?? Error(result.stderr);
  return JSON.parse(result.stdout);
}

function snapshot(name) {
  const projection = JSON.parse(read(args[name]));
  const db = sqlite(args[name + "-db"]);
  const same = projection.entries.every(e => {
    const stored = db.installations[e.id];
    return stored && stored.available === e.available && stored.embedded === !!e.embeddedIn;
  });
  if (!same || projection.entries.length !== db.counts.installation) {
    throw Error("Summary does not have the snapshot's installation inventory");
  }
  return {projection, db};
}


const sameSet = (a, b) => isDeepStrictEqual(new Set(a ?? []), new Set(b ?? []));
const kind = value => String(value ?? "").trim().toLowerCase();
const canonical = value => kind(value).normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, "");
const question = decision => decision.reason.replace(/#\d+/g, "#");
const isEstablished = e => ["confirmed_thread","bundled_thread","recorded_link"].includes(e.f95Reason);
function labelWarnings(label, reference, creator) {
  if (!label || !reference || kind(label) === kind(reference)) return [];
  const warning = [];
  if (canonical(label) === canonical(creator)) warning.push("creator");
  if (/^[A-Z\d_]{2,9}$/.test(label) && reference.length > label.length) warning.push("acronym");
  if (/[^\p{Script=Latin}\p{N}\p{P}\p{Z}\p{S}]/u.test(label) &&
      !/[^\p{Script=Latin}\p{N}\p{P}\p{Z}\p{S}]/u.test(reference)) warning.push("different writing system");
  if (/[_]|(?:^|\W)(?:pc|win32|win64|windows|linux|mac|alpha|beta|release|v\d+(?:\.\d+)+)(?:\W|$)/i.test(label))
    warning.push("packaging");
  if (/^[a-z]+(?:[A-Z]+[a-z]*)+$|^[A-Z][a-z]+[A-Z]/.test(label) && /\s/.test(reference)) warning.push("joined words");
  if (canonical(label) === canonical(reference) && kind(label) !== kind(reference)) warning.push("formatting");
  return warning;
}

// This is cache availability, not a guarantee that a renderer decoded a cover.
// A thread ID guessed from a filename is not a confirmed cover source.
function artIndex(db) {
  const local = new Map(), chosen = new Set(db.chosen), direct = new Set(db.f95Art.map(String));
  for (const row of Object.values(db.installations)) {
    if (row.embedded || !row.available || !row.eligible) continue;
    if (!local.has(row.media)) local.set(row.media, []);
    local.get(row.media).push(row.package);
  }
  return (m, active) => {
    const binding = db.pages[m.id];
    const via = binding && db.pageArt[binding.page];
    const packageSource = local.get(m.id)?.slice(0,3).find(Boolean);
    const workIds = new Set(active.map(e=>e.f95Work?.id).filter(Boolean));
    let hint;
    if (m.accountThreads?.length === 1) hint = m.accountThreads[0];
    else if (binding?.state === "details-under-review" && !binding.providers.length && !binding.f95.length &&
      workIds.size === 1 && active.some(e=>e.f95Work?.id && isEstablished(e))) hint = workIds.values().next().value;
    else if (!binding && workIds.size === 1 && m.identity?.confirmed) hint = m.identity.id;
    const f95 = !!hint && direct.has(String(hint));
    const source = chosen.has(m.id) ? "chosen" : via ? "page/" + via :
      f95 ? "local/F95" : packageSource ? "local/" + packageSource : "none";
    return {source, via:via ?? null, packageSource:packageSource ?? null, f95};
  };
}

function classify(ui, sample, db, projection) {
  const {work, diagnostics} = ui;
  const entries = new Map(projection.entries.map(e=>[e.id,e]));
  const copiesOf = m => work.installationsFor(m, entries);
  const active = projection.entries.filter(e=>e.available && !e.embeddedIn);
  const art = artIndex(db);
  const cards = sample.compact.rows.map(m => {
    const members = sample.compact.stacks.get(m.id) ?? [m];
    const family = sample.compact.families.get(m.id);
    const branches = work.playableChoices(members, members.flatMap(copiesOf));
    const choice = sample.compact.byGame.get(m.id);
    const parts = branches.rows.map(b => ({
      media: b.game.id, copy:b.entry.id, version:b.entry.version, title:b.entry.detectedTitle,
      part:b.part, label:b.label, role:b.role, duplicateLauncher:b.sameFile,
      launchable:!!b.entry.launcher, launcherKnown:!!b.entry.launchIdentity,
      preferred:b.preferred, recommended:branches.recommended?.entry.id === b.entry.id,
      declared:!!b.entry.packageTitleDeclared, creator:b.entry.packageCreator ?? null,
      rawAlias:b.rawExe, match:b.entry.f95Reason, selected:b.entry.f95Work?.id ?? null,
      storedConfirmation:db.installations[b.entry.id]?.confirmation ?? null,
    }));
    return { representative:m.id, title:members.length>1 ? family?.title || work.displayName(m) : work.displayName(m),
      members: members.map(g=>g.id), state:choice.state, reason:choice.reason, action:choice.action,
      target:choice.target.id, targetCopy:choice.copy?.id, count:branches.copies,
      parts:branches.parts, playable:branches.playableParts, branches:parts };
  });
  const mapping = new Map(cards.flatMap(c=>c.members.map(id=>[id,c])));
  const rows = projection.media.map(m => {
    const card = mapping.get(m.id), choice = sample.compact.byPage.get(m.id);
    const identity = m.identity ?? {}, threads = m.accountThreads ?? [];
    const page = db.pages[m.id], valid = !!m.accountTracked;
    const classification = !valid ? "unbound" : m.accountNeedsDetails ? "pending" : "complete";
    const copies = copiesOf(m).filter(e=>e.available);
    const established = new Set([...threads, ...(m.providers ?? []).filter(p=>kind(p.provider)==="f95").map(p=>p.id),
      ...copies.filter(isEstablished).map(e=>e.f95Work?.id), identity.confirmed ? identity.id : null].filter(Boolean));
    const listing = db.listing[identity.id];
    const title = work.displayName(m);
    const providerTitle = identity.title || listing?.title;
    const labels = labelWarnings(title,providerTitle,identity.creator || listing?.creator);
    const sources = diagnostics.pageSources(m);
    const verified = work.hasProvider(m) || !!established.size;
    const published = work.knownPublication(m);
    const fresh = !!(identity.release && !identity.release.stale ||
      m.published?.some(p => p.version && p.stale === false));
    const comparable = m.updateEvidence?.newerThanInstalled != null;
    const aliasInventory = new Set([title,m.title,m.storedTitle,...m.aliases,identity.title].filter(Boolean));
    const flags = [];
    const flag = (ok, name) => { if (ok) flags.push(name); };
    flag(valid !== !!page?.title, "trackingMismatch");
    flag(valid && page?.page !== m.accountEntity, "pageIdMismatch");
    flag(valid && !!m.accountNeedsDetails !== (page?.state === "details-under-review"),"pageDetailsMismatch");
    flag(valid && !sameSet(m.accountProviders,page?.providers), "verifiedProvidersMismatch");
    flag(valid && !sameSet(threads, page?.f95), "pageThreadsMismatch");
    flag(choice.state === "linked" && !verified, "linkedWithoutConfirmedId");
    flag(choice.state === "unlinked" && verified,"unlinkedDespiteConfirmedId");
    flag(choice.state === "unlinked" && !!identity.id,"unlinkedDespiteSelectedId");
    flag(choice.state === "linked" && established.size>1,"linkedDespiteConflictingIds");
    flag(!!m.installed !== !!copies.length,"installedMismatch");
    flag(comparable && !published, "comparableWithoutPublication");
    flag(!!identity.confirmed && !!providerTitle && labels.some(l=>l!=="formatting") &&
      !["user","catalog"].includes(identity.titleSource),"confirmedTitleWarning");
    return {
      id:m.id, card:card.representative, state:choice.state, reason:choice.reason, action:choice.action,
      cardState:card.state, targetCopy:choice.copy?.id, title, saved:m.title, original:m.storedTitle,
      aliases:m.aliases, distinctNames:aliasInventory.size, titleFrom:identity.titleSource,
      suggestedTitle:providerTitle, titleWarnings:labels, creator:identity.creator, pageTitle:page?.title,
      install:m.installState, version:m.version, storedInstallations:m.installations, copies:copies.length,
      active:m.active, primaryChosen:!!m.primaryChosen, localUpgrade:!!m.update,
      saveEvidence:!!m.savesFound, savePlayed:!!m.savePlayed, history:!!m.hasHistory,
      account:classification, source:sources, providers:m.accountProviders ?? [], accountThreads:threads,
      confirmedThreads:[...established], selectedId:identity.id, local:!!identity.local,
      identity:identity.state, aliasSupported:!!identity.aliasSupported, verified,
      metadata:work.hasMetadata(m), metadataFrom:identity.metadataFrom ?? [],
      f95Lookup:diagnostics.lookupState(m), vndbLookup:diagnostics.vndbState(m),
      rawLookup:m.f95Lookup, listedVersion:identity.listedVersion, published,
      releaseVersion:identity.release?.version, fresh, comparable, release:m.releaseState,
      evidence:m.updateEvidence?.comparisonReason, art:art(m,copies), flags,
    };
  });
  const cardParts = cards.flatMap(c=>c.branches);
  const byId = new Map(rows.map(r => [r.id,r]));
  for (const c of cards) {
    const covered = [c.representative, ...c.members].map(id => byId.get(id)).find(r=>r.art.source!=="none");
    c.cover = covered?.id;
    c.coverSource = covered?.art.source ?? "none";
  }
  const reasons = list => frequency(list, question);
  const result = {
    database: db.counts,
    records: {
      media:rows.length, activeRecords:count(rows,r=>r.copies), bindings:count(rows,r=>r.account!=="unbound"),
      allInstallationRows:projection.entries.length, availableFolderRows:active.length,
      availablePhysical:work.physicalCount(active), availableLaunchers:count(active,e=>e.launcher),
      uniqueKnownLauncherIds:unique(active.map(e=>e.launchIdentity)),
      missingLauncher:count(active,e=>!e.launcher), embeddedRows:count(projection.entries,e=>e.embeddedIn),
      unavailableNonEmbedded:count(projection.entries,e=>!e.available&&!e.embeddedIn),
      installStatus:frequency(rows,r=>r.install),
      withSaveEvidence:count(rows,r=>r.saveEvidence), unavailableWithSaveEvidence:count(rows,r=>r.install==="unavailable"&&r.saveEvidence),
      noInstallationRowsWithSaveEvidence:count(rows,r=>!r.storedInstallations.length&&(r.history||r.saveEvidence)),
    },
    identity: {
      state:frequency(rows,r=>r.identity), external:frequency(rows,r=>r.state), reasons:reasons(rows),
      confirmedProvider:count(rows,r=>r.verified),
      confirmedF95:count(rows,r=>r.confirmedThreads.length>0),
      distinctConfirmedF95:unique(rows.flatMap(r=>r.confirmedThreads)),
      localConfirmedWithoutAccountF95:count(rows,r=>r.local&&!r.accountThreads.length),
      suggestedIdWithoutVerifiedProvider:count(rows,r=>r.identity==="suggestion"&&!r.verified),
      selectedWithoutConfirmation:count(rows,r=>r.selectedId&&!r.confirmedThreads.length),
      installationReasons:frequency(active,e=>e.f95Reason),
      installationEvidence:frequency(active,e=>!e.f95Work?.id ? "none" : isEstablished(e) ? "confirmed" : "suggested"),
      pageAndProvider:frequency(rows,r=>[r.account,r.source,r.identity].join("/")),
      pageAndEvidence:frequency(rows,r=>[r.account, r.verified?"confirmed":"none", r.metadata?"metadata":"noMetadata",r.published?"published":"noRelease",r.state].join("/")),
      pageVsCard:frequency(rows,r=>r.state + "/" + r.cardState),
      provenance:frequency(rows,r=>r.metadataFrom.join("+")||"none"),
      metadataWithoutVerifiedProvider:count(rows,r=>r.metadata&&!r.verified),
      confirmedWithoutMetadata:count(rows,r=>r.verified&&!r.metadata),
      incompleteWithConfirmedProvider:count(rows,r=>r.account==="pending"&&r.verified),
      incompleteWithMetadata:count(rows,r=>r.account==="pending"&&r.metadata),
      needsReviewWithConfirmedProvider:count(rows,r=>r.state==="review"&&r.verified),
    },
    versions: {
      installedKnown:count(rows,r=>r.copies&&r.version), installedUnknown:count(rows,r=>r.copies&&!r.version),
      listingVersion:count(rows,r=>r.listedVersion), listedOnly:count(rows,r=>r.listedVersion&&!r.published),
      publication:count(rows,r=>r.published), staleOnly:count(rows,r=>r.published&&!r.fresh),
      fresh:count(rows,r=>r.fresh), comparable:count(rows,r=>r.comparable),
      releaseState:frequency(rows,r=>r.release), localUpgrade:count(rows,r=>r.localUpgrade),
      comparison:frequency(rows,r=>r.evidence),
    },
    titles: {
      from:frequency(rows,r=>r.titleFrom), namesDiffer:count(rows,r=>r.title!==r.saved),
      withAliases:count(rows,r=>r.aliases.length), multipleNames:count(rows,r=>r.distinctNames>1),
      supportedSuggestions:count(rows,r=>r.aliasSupported),
      candidateLabels:frequency(rows.flatMap(r=>r.titleWarnings.map(t=>r.identity+"/"+t)),t=>t),
      distinctConfirmedTitles:count(rows,r=>r.identity==="confirmed"&&r.suggestedTitle&&canonical(r.title)!==canonical(r.suggestedTitle)),
      genericSavedLabels:count(rows,r=>r.titleWarnings.length&&r.titleFrom==="pending"),
    },
    artwork: {
      cachePriority:frequency(rows,r=>r.art.source), withEligibleCache:count(rows,r=>r.art.source!=="none"),
      missingByPage:frequency(rows.filter(r=>r.art.source==="none"),r=>r.account),
      pendingWithCover:count(rows,r=>r.account==="pending"&&r.art.source!=="none"),
      pageVia:frequency(rows,r=>r.art.via), eligiblePackage:frequency(rows,r=>r.art.packageSource),
      coverByStatus:frequency(rows,r=>r.state+"/"+(r.art.source==="none"?"missing":"present")),
      eligibleRepresentative:count(cards,c=>c.cover===c.representative),
      eligibleGroupedCard:count(cards,c=>c.cover),
      missingRepresentativeWithCoveredSibling:count(cards,c=>c.cover&&c.cover!==c.representative),
    },
    grouping:{
      cards:cards.length, multiplePages:count(cards,c=>c.members.length>1),
      withLaunchers:count(cards,c=>c.playable), multipleParts:count(cards,c=>c.parts>1),
      multipleInstallations:count(cards,c=>c.count>1), groupedPageCount:cards.filter(c=>c.members.length>1).reduce((n,c)=>n+c.members.length,0),
      playableParts:cards.reduce((n,c)=>n+c.playable,0), copiesRepresented:cardParts.length,
      labelsMissing:count(cardParts,b=>!b.label), duplicatePartLabels:count(cards,c=>unique(c.branches.map(b=>b.label))!==c.branches.length),
      branchRoles:frequency(cardParts,b=>b.role||"only"), missingVersion:count(cardParts,b=>!b.version),
      validPreferred:count(cardParts,b=>b.preferred), recommended:count(cardParts,b=>b.recommended),
      distinctStates:frequency(cards,c=>c.state), reasons:reasons(cards),
    },
    warnings:frequency(rows.flatMap(r=>r.flags),f=>f),
  };
  if (rows.length !== mapping.size || !sameSet(cardParts.map(b=>b.copy),active.map(e=>e.id)) || cardParts.length!==active.length)
    throw Error("Presentation dropped or duplicated records or installations");
  return {rows, cards, result};
}


function difference(left, right) {
  const index = new Map(right.map(r=>[r.id,r]));
  if (index.size !== left.length || left.some(r=>!index.has(r.id)))
    throw Error("This comparison expects the same records in both snapshots");
  const result = new Map();
  for (const row of left) {
    const next = index.get(row.id);
    for (const name of new Set([...Object.keys(row), ...Object.keys(next)])) {
      if (!isDeepStrictEqual(row[name], next[name])) result.set(name, (result.get(name) ?? 0)+1);
    }
  }
  return Object.fromEntries(result);
}

const earlier = frontend(args.earlier), current = frontend(cwd);
const before = snapshot("before"), after = snapshot("after");
const entryDiff = difference(before.projection.entries, after.projection.entries);
const stable = ["id","path","launcher","media","root","available","embeddedIn","version","detectedTitle","title"];
if (stable.some(field => entryDiff[field])) {
  throw Error("Cannot backfill the earlier package hints because installation identities changed");
}
// Only fill immutable launcher/declared-package clues unavailable in old summaries.
// Actual older UI counts always use their original projection with no additions.
const postIndex = new Map(after.projection.entries.map(e => [e.id,e]));
const comparable = {...before.projection, entries: before.projection.entries.map(original => {
  const currentEntry = postIndex.get(original.id);
  const entry = {...original};
  for (const field of ["launchIdentity", "packageTitleDeclared", "packageCreator"])
    if (!(field in entry) && field in currentEntry) entry[field] = currentEntry[field];
  return entry;
})};
const old = measure(earlier, before.projection);
const oldLens = measure(current, comparable);
const recent = measure(current, after.projection);
const pre = classify(current,oldLens,before.db,comparable);
const post = classify(current,recent,after.db,after.projection);
const details = {
  earlierCards:old.compact.rows.map(m => ({id:m.id, title:earlier.work.displayName(m),
    members:(old.compact.stacks.get(m.id) ?? [m]).map(g=>g.id)})),
  before: {rows:pre.rows,cards:pre.cards},
  after: {rows:post.rows,cards:post.cards},
};
const checks = {
  sameSourceInventory: stable.every(k => !entryDiff[k]),
  projectedEntryDifferences:entryDiff,
  projectedMediaDifferences:difference(before.projection.media, after.projection.media),
  auditRowsChanged:difference(pre.rows,post.rows),
  allCurrentCountersAgree: recent.result.cards.countersDifferentFromShown.length === 0 &&
    recent.result.pages.countersDifferentFromShown.length === 0 &&
    recent.result.pages.facetCountersDifferentFromShown.length === 0,
  cardsExclusive: recent.result.cards.header.linked + recent.result.cards.header.review +
    recent.result.cards.header.unlinked === recent.result.cards.quick.all,
  pagesExclusive: recent.result.pages.header.linked + recent.result.pages.header.review +
    recent.result.pages.header.unlinked === recent.result.pages.quick.all,
  distinctConfirmationIdsUnchanged:sameSet(Object.values(before.db.installations).map(r=>r.confirmation),
    Object.values(after.db.installations).map(r=>r.confirmation)),
  confirmationAssignmentsChanged: count(Object.keys(before.db.installations),
    i=>before.db.installations[i].confirmation!==after.db.installations[i]?.confirmation),
};
const summary = {
  format:1,
  method:[
    "Actual earlier UI over the unmodified earlier projection.",
    "Common current UI over both frozen snapshots. Only the earlier replay uses backfilled immutable package clues.",
    "Quick counters count shown cards. Diagnostics count individual entries, including the no-filter totals.",
    "Cache counts are validated eligible entries. They cannot guarantee successful image decoding.",
  ],
  checks, earlierUi:old.result, baseline:{ui:oldLens.result,...pre.result}, after:{ui:recent.result,...post.result},
};
if (args.presentation) {
  const projection = JSON.parse(read(args.presentation));
  const diff = difference(after.projection.media, projection.media);
  const withoutDisplay = m => {
    const {displayTitle, identity, ...rest} = m;
    const {titleSource,...evidence} = identity ?? {};
    return {...rest, identity:evidence};
  };
  const reviewChanges = difference(after.projection.entries,projection.entries);
  if (Object.keys(reviewChanges).some(k=>!["f95Limited","f95SameTitle","f95ReviewHit"].includes(k)) ||
      Object.keys(difference(after.projection.media.map(withoutDisplay),projection.media.map(withoutDisplay))).length)
    throw Error("Updated projection changed more than display titles and review clues");
  for (const e of projection.entries) {
    if (e.f95ReviewHit && (e.f95Work || e.f95Reason !== "search_limited" || !e.f95Limited ||
        !after.db.limited[e.id]?.some(t=>isDeepStrictEqual(t,e.f95ReviewHit))))
      throw Error("Review lead is missing from the saved limited search or has an accepted thread");
  }
  const sample = measure(current,projection);
  const final = classify(current,sample,after.db,projection);
  summary.presentation = {changedFields:diff, reviewChanges, ui:sample.result, titles:final.result.titles,
    grouping:final.result.grouping, warnings:final.result.warnings, artwork:final.result.artwork};
  const {cards,pages}=sample.result;
  if ([cards,pages].some(view=>view.countersDifferentFromShown.length ||
        view.header.linked + view.header.review + view.header.unlinked !== view.quick.all) ||
        pages.facetCountersDifferentFromShown.length)
    throw Error("Updated presentation has inconsistent counts");
  details.presentation = {rows:final.rows,cards:final.cards};
}
const output = (path, value) => writeFileSync(path, JSON.stringify(value,null,2)+"\n", {flag:"wx",mode:0o600});
if (args.details) output(args.details,details);
if (args.aggregate) output(args.aggregate,summary);
else console.log(JSON.stringify(summary,null,2));
if (!checks.allCurrentCountersAgree || !checks.cardsExclusive || !checks.pagesExclusive || checks.confirmationAssignmentsChanged)
  process.exitCode=1;
