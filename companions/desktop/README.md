# OmniList Desktop

OmniList Desktop scans installed PC games, helps identify them in the OmniList catalog, and manages local versions and saves. The Tauri window and JSON CLI share a Rust service and SQLite database. The app uses the current user's local application data directory under `OmniListDesktop`. On Windows this is `%LOCALAPPDATA%\OmniListDesktop`.

## Project at a glance

- **Library** scans package files for title, engine and installed version. Filter by engine or link status. Table, Grid and Sidebar show version updates in the list, and Sidebar opens details alongside it.
- **Settings → Account & app → F95 connection** checks for OmniList Browser in your default browser when you choose to sign in. Approve searches there or use Desktop’s own F95 window. Desktop checks My List, known IDs and verified catalog matches first. [F95 setup and privacy](docs/f95-workflows.md#how-to-use-it) explains both options.
- **Library → Diagnostics** separates provider coverage from lookup outcomes. Use **Linked with data** and **Linked without data** to check page completeness. Right-click a game and choose **Review F95 match** to check candidates or paste a thread URL or number.
- **Updates → Later** holds skipped releases and one-day or one-week reminders. A different published version appears normally. The game overview also shows similar library games and explains the connection. See [F95 discovery and release workflows](docs/f95-workflows.md).
- **Library → Multiple installations** shows games with more than one available folder. **Choose primary installation** narrows that list to games awaiting your choice. Open **Installations** on the game page to play one copy once or choose **Make primary**. Both options preserve your folders and saves. Only the extra copies offer **Review cleanup**, with a separate confirmation before quarantine.
- **OmniList account** connects Desktop to the Website for shared catalog identity and personal tracking. The local database stores installations, paths, saves, and observed sessions.

| Directory | Contents |
| --- | --- |
| [src](src) | Vue views and the Desktop state store |
| [src-tauri](src-tauri) | Tauri app, JSON CLI, scanner, SQLite library, updates and save management |
| [tools](tools) | Local F95 worker, Windows release build and smoke tests |
| [docs](docs) | Engineering references and Windows release and recovery guides |

## Run the desktop app

With Node 22.12+, Rust stable and the [Tauri 2 platform prerequisites](https://v2.tauri.app/start/prerequisites/), run these commands from the checkout.

```sh
npm ci
npm run tauri dev
```

For a standalone development binary with embedded assets, run `npm run tauri build -- --debug --no-bundle`. On Windows open `src-tauri/target/debug/omnilist-desktop.exe`. Dependency installation and compilation require network access on a fresh machine. Local library operations can run offline. Account sync and provider lookups require network access.

1. Open **Settings ? Library directories**. Add two separate game folders or parent directories, then choose **Scan directories**.
2. Open a game to inspect its installation path, launcher, observed versions, and save locations. Use **Needs review** to find conflicting titles. Review the target path before linking. You can also link installations whose titles differ.
3. Choose **Create verified backup**. **Preview recovery** verifies the stored bytes and shows the source mapping. **Create recovery copy** materializes the selected snapshot under a fresh app-owned recovery directory. The numbered subdirectories correspond to the locations in the preview. Discarding this copy reverses the recovery. Applying it inside a game is a separate manual operation with the game closed.
4. Choose **Launch game**. The detail page refreshes observed sessions. On Windows you can enable a verified post-session backup in **Installation settings**.

## Reconcile, preserve and remove installations

- **Reconcile → Save inventory** lists recorded folders, recognized save-slot filenames, persistent files, and snapshot records. Open **Saves** for any associated game or copy, including when a folder is shared. Back returns to the same results. **Play evidence** summarizes filename evidence by game and cannot establish a played version.
- **Reconcile** previews the existing OmniList local-generator JSON export. Exact installation paths carry over original folder and grade evidence. Add a folder or grade rule to fill missing ratings, categories and collections on exact-path matches. Existing values take precedence. Unmatched rows with a supported provider identifier enter the import queue. An exact F95 thread or VNDB ID can be followed through the authenticated catalog import. Use **Identity groups** to review provider, alias and save-namespace evidence and explicitly group copies. Undo a grouping from the installation detail.
- **Overview ? Personal progress** records unstarted, in progress, caught up, completed, dropped or on hold independently of publisher status. Caught up requires an explicit played version. Mark a title followed to keep it in Updates even after uninstall. Historical save timestamps and versions remain evidence only.
- **Reconcile → Save-only backup destination** can use an existing local folder, external drive or folder synchronized by a cloud client. Snapshots hash files, reuse unchanged content in the chosen store and verify the materialized recovery copy. Keep the full object store and its manifests together. Use **Attach portable snapshot** from a media page to register one manifest in a new library. Historical save-only entries can have snapshots without an installation. Where unassociated namespaces are available, assign them to an existing game or keep them as save-only entries.
- **Cleanup** lists older local copies, retained rollback files, caught-up or completed games, and other available installations. Select copies and measure them to review exact paths, logical bytes and possible blockers. Confirm the selection and any unresolved-save exception. OmniList verifies a separate save snapshot and moves approved files to quarantine on the same drive. Restore a quarantined copy to an empty original path, or preview and separately authorize permanent deletion by typing **PERMANENTLY DELETE**. Quarantine still uses disk space. The permanent-deletion estimate is based on logical bytes and actual free-space changes can differ.
- The cleanup flow revalidates ownership, save paths, registered roots, observed sessions and visible process executable or working-directory paths. Close the game before proceeding. A blocked, missing or changed path stays in review. Cleanup requires an installation inside a registered parent library directory. After removal the media record, rating, played release, session history, provider references and save snapshot remain in Library. A recovery preview can select ordinary slots, persistent data or the full snapshot and writes to a fresh recovery copy for manual application.

## Browse and manage the library

- **Library** shows one entry per local media identity and separate counts for titles in OmniList and titles installed on this PC. Choose Sidebar, the configurable Table, or the artwork Grid. Search titles and aliases. Sort by title, release date, ratings, provider vote count, installation count, or play history. Include or exclude tags, and filter on categories, collections, versions and install state. Right-click a title or focus it and press **Shift+F10** for its version, categorization, and folder actions.
- **Saves** marks a main detected Ren’Py folder when a literal game configuration and observed save files agree. A populated AppData location can be primary even when the installation has its own save directory. Select a folder manually when the package has an unresolved namespace or competing locations. **Attach portable snapshot** is under **Advanced backup and recovery**. Keep snapshots on a separate drive if you need protection from drive loss.
- **Review** lists specific issues. Open **Installations** to compare copies, confirm a title match, dismiss it, or undo a grouping. A rescan folds a matching embedded platform copy into its package and retains the old record's backup and session history. Separate releases stay separate unless you group them.
- **Updates** separates playable local copies newer than the recorded played version, published releases without an available installation, and staged operations. One game can appear in both release lists. The account rating filter works for tracked games, including unfollowed titles. For a downloaded copy, use **Local replacement review** to preview a switch of the preferred installation and protect known saves. Both copies remain available.
- In **Storage → Move installations**, choose a registered source folder and select individual copies. Search and pagination include each grouped game's versions separately. Choose another eligible folder to preview copy size and compare it with free space on the destination volume. **Stage valid moves** creates verified copies for individual activation in **Installations**. The original stays in place for rollback. **Advanced storage review** contains duplicate and replacement comparisons, pending stage counts, and directory size measurements.
- **Activity** shows sessions observed by OmniList. Confirmed playtime and unknown termination are displayed separately. Historical save evidence does not contribute to the session totals.
- **Settings** manages theme, directory names and roles, exclusions, root-by-root scanning, and account connection. Discovery previews can scan a chosen directory or Downloads without registering it. The optional Windows Everything preview uses the official ES helper against a selected folder and requires a desktop Everything instance with IPC available in the current Windows session. Historical AppData or environment-override saves can be kept as save-only entries.

Scans commit a root at a time. Cancelling drops the unfinished root's changes. Files in excluded paths and embedded runtime trees are skipped. Select **Scan directory** for a single-root refresh. Historical save inventories and storage size measurements are bounded or on demand. Registered directory paths and full file lists appear where needed for management.

Detected versions retain their provenance. Literal options and package-name estimates describe the installed release. Explicit runtime logs describe past observations. Save files, compiled scripts and game-archive contents stay opaque. A version comparison requires a sufficiently comparable numeric format. Chapter and mixed-channel versions remain in review.

## Connect to the OmniList catalog

Sign in to OmniList to check installed games against your account. Use the game's **Overview** for individual catalog searches and linking. The desktop caches game metadata, VNDB and F95 references, provider-specific releases and scores, and approved artwork. Community and provider ratings keep their separate scales. Vote count sorting uses one named provider. Fields the backend does not return stay unavailable.

Choose **Sign in to OmniList**. Desktop 0.4.11 and later open OmniList in your default browser. Sign in to the website if needed, then select **Review connection** and **Allow connection**. Desktop finishes signing in automatically without asking you to enter a code. Windows protects linked credentials with user-scoped DPAPI. Desktop uses the built-in `https://omnilist-mevn.herokuapp.com` origin and the Companion v1 API.

Use **Bulk account sync** to preview ratings, status, played versions, follows and collections. A preview belongs to the current sign-in, so restarting or switching accounts requires a new preview before applying changes. The website checks revisions and deduplicates retried writes. **Browser inbox** reviews stay local, and an unknown installed version does not block review or tracking sync. Sign out to clear saved credentials and revoke the Desktop session. If offline, the panel reports that website revocation could not be confirmed. Use **Connected apps** on the website's `/link` page to revoke the session later. Scans, file paths, saves and launch history stay local.

[Engineering references and provider boundaries](docs/engineering-references.md)

## First install, update and rollback

For a first install, go to **Storage → Install a new game from a ZIP**. Select a trusted Ren’Py ZIP and a registered library directory. **Preview ZIP** estimates the extracted size. **Extract for review** stages the files without opening the game or creating a tracking record. Check the title, version, launcher and save paths before selecting **Install this copy**. The original download stays in place. Reopen Storage to resume a pending review.

For the signed-in rating, save backup and removal sequence, see [Desktop pilot checks](docs/desktop-reconciliation.md#first-use).

Expand **Move or update installation** in the game detail page. Select a registered destination library outside the package, then choose a move, an extracted release directory, or a ZIP. Review the source and destination, stage the copy, and review the detected game, version, save namespace and proposed save paths. ZIP metadata becomes available after safe extraction. Confirm activation only for the intended game.

Activation verifies the staged tree again, backs up files in known and manually selected save directories, and commits the new active path in SQLite. The installation ID, media link, versions, sessions and backup references stay together. The old directory remains available for rollback. A rollback also backs up the current saves and checks integrity before switching. Updates with shared external saves can change state used by both game versions. A rollback switches game files; use the snapshot recovery preview to inspect earlier save data.

Local-to-local and external save mappings are suggestions. The review identifies shared locations and persistent-file collisions. Recovery writes into a separate directory. Applying a recovery copy to a game requires a manual compatibility decision with all instances closed.

A failed or interrupted stage keeps the active version available. Reopen the app to see its operation record. A verified ready operation can be activated after restart. Abandon an incomplete or damaged operation and stage a fresh copy. A failed activation transaction can be retried after fixing the cause. Inactive package trees are excluded from discovery. **Review retained copy** rechecks both trees after a move and can reveal the original in the file manager. Use Cleanup to quarantine a verified retained copy. Restore its original path before requesting rollback. The application never automatically removes an original. Abandoned or abruptly interrupted staging containers can require manual disk cleanup.

For a rename or move outside OmniList, scan both registered roots. Open the unavailable record and choose **Reassociate a moved installation**. The picker prioritizes a matching bounded content sample and then a matching title. Confirm the newly discovered path. The original must be missing and the discovered record must still be an unlinked discovery with no independent history. Reassociation always requires confirmation, including when a drive is disconnected.

## CLI

Build the headless binary with `cargo build --locked --manifest-path src-tauri/Cargo.toml --bin omnilist --no-default-features`. It accepts one JSON request on stdin and writes JSON on success. It exits nonzero on errors. Supply `--data DIR` to isolate the database, snapshots and recovery files outside the game roots. Omit it to share the desktop library.

```powershell
$cli = '.\src-tauri\target\debug\omnilist.exe'
@{op='register'; path='D:\Games'} | ConvertTo-Json | & $cli
@{op='register'; path='E:\Library'} | ConvertTo-Json | & $cli
'{"op":"scan"}' | & $cli
'{"op":"library"}' | & $cli
```

| Operation | JSON fields | Result |
| --- | --- | --- |
| register, detect, compatibility | path | Register a root, inspect a package, or emit an anonymous structural report |
| scan, library, diagnostics | | Discovery counts and warnings, detailed local library, or anonymous counts and SQLite check |
| link, dismiss | installation, media | Confirm or dismiss a media match |
| add_save, remove_save | installation, path | Persist or deselect a manual save directory |
| configure | installation and any of title, version, launcher, post_backup | Set media title, version override, a detected launcher, or boolean backup preference |
| backup | installation | Snapshot ID, verified file count and coverage |
| verify, preview, restore | snapshot | Validate bytes, inspect file mappings, or create a verified recovery copy |
| launch | installation, optional boolean wait | Start a session. Set wait to true to keep a headless observer alive through exit |
| acknowledge_exit | session | Record user confirmation of an unobserved exit without attributing duration |
| preview_zip, stage_zip | source, root and the preview’s reviewDigest as expected for stage_zip | Review a first install and extract it into a private staging directory |
| zip_installations, review_zip, abandon_zip | operation for review or abandonment | Inspect pending ZIPs or close a review while retaining the extracted files |
| install_zip | operation, review and approved | Register this local copy after verifying the extracted reviewDigest |
| plan, stage | installation, root, optional source and preview digest as expected for stage | Omit source for a move. Supply a directory or ZIP for an update |
| review, activate, rollback, abandon | operation | Review paths and save mappings, activate a verified tree, restore a prior version, or close a pending stage |
| cleanup_preview, reveal_retained | operation | Verify both sides of an active move and optionally open the retained copy in a file manager |
| reassociate | installation, discovered | Attach a newly discovered path to the missing installation ID |
| scan_root, scan_status, cancel_scan | path for scan_root | Refresh one registered root, read or cancel an in-process scan |
| discover, discover_everything | optional path, or helper and path | Preview candidate roots and packages |
| root_settings, set_excluded | path, name, role or path, excluded | Set directory metadata or exclusions |
| save_history, keep_history | none, or path and title | Inspect unmatched saves or preserve a save-only media record |
| storage, measure_storage | path for measure_storage | Read volume metadata or measure logical bytes under a registered root |
| organize, unlink, set_active | media and organization data, or installation | Save local organization, undo grouping, or choose a preferred installation |
| local_replacement | installation, preview | Review or switch a registered copy after protecting known saves |
| catalog_search, catalog_link, catalog_refresh | origin and query, origin/media/entity, or media | Search, link and refresh official catalog data |
| progress | media, state, played_version, followed | Set personal progress independently of an installation |
| save_inventory, save_backup_root | optional path for save_backup_root | Inventory save locations or read/change the independent snapshot location |
| backup_historical, import_snapshot | media, or media and path to the manifest | Back up historical locations or register a verified portable snapshot |
| recover_files | snapshot, mode (all, slots, persistent), preview, optional existing target folder | Map or recover selected files to a new directory |
| cleanup_candidates, removal_preview | selections for removal_preview | List candidates and measure exact selected paths, without writes to installed games |
| quarantine | selections with review from removal_preview, approved, acknowledge | Recheck each path, verify an independent snapshot and quarantine approved files. Retained copies also require accept_replacement |
| removal_history, purge_preview | id for purge_preview | List removal history or recheck one quarantined copy |
| finish_removal | id, purge, confirmation and the latest purge_preview review when deleting | Restore a copy or confirm permanent deletion |
| inspect_import, apply_import | path, rules, plus digest and approved for apply_import | Preview or apply an exact-path organization import |
| match_groups, group_batch | media, installations and approved for group_batch | Review candidate groups or explicitly link selected copies |
| follow_source | provider, external_id, optional media | Import a supported catalog provider ID and follow the game |
| companion_preview, companion_apply | reset for preview, or plan, entities, direction and publish_collections | Preview or apply the current website?s incremental account sync |
| device_start, device_poll, device_cancel | Set `origin` for start. Pass its `attempt` to poll or cancel in the same `--stream` process. Poll returns the next delay. | Start or cancel website-mediated sign-in |
| device_restore, device_disconnect | Use the same `--data` directory | Verify a saved session or sign out |

Cleanup selections contain the installation ID, exact path and an optional retained flag. Preview shows potential blockers and logical size. Quarantine requires approval. Permanent removal uses finish_removal with purge true and confirmation PERMANENTLY DELETE. Keep the CLI process alive with --stream for authenticated workflows. It accepts one request and writes one result or error response per line.

## Detection and preservation

The adapter reads bounded literal metadata from loose options, prefers a native launcher paired with its Python launcher file, and accepts a manual choice among detected executables. A version inferred from a package folder is marked probable. Archived scripts, compiled configuration and pickle-based save formats remain opaque. The desktop reports the source of title and version estimates.

Save discovery inventories existing local saves, the game namespace under the environment override or a portable ancestor, and the standard platform location. This deliberately includes existing older locations for preservation. The environment override takes precedence when proposing an effective destination. A custom effective savedir or an unknown namespace produces an unresolved status. A sibling directory containing persistent data is a manual-review suggestion. Verified snapshots cover the selected directories and record the static coverage limit. They cannot establish compatibility between game versions. [Ren'Py save path implementation](https://github.com/renpy/renpy/blob/master/renpy.py)

Windows launches enter an isolated job before the launcher starts running. The observer looks for a job member running from the package runtime directory or loading its bundled librenpython DLL in-process, and waits until the job is empty. Only corroborated sessions receive a process-tree duration. Fast, unrecognized, externally dispatched or unobservable runtimes can remain uncertain. Linux and macOS currently report launcher exit with unknown game end. Each launch has a separate session. Losing an observer leaves the duration unknown. The Windows post-session workflow checks the active installation, outstanding sessions and the save inventory before publishing a snapshot. Independently launched games and writes by other applications are outside this observer.

Managed copies reject symlinks, Windows reparse points and special files. Directory staging checks the source and copied bytes. ZIP import accepts stored and deflated regular files and directories, enforces entry and expanded-size limits, and rejects unsafe paths, special entries and duplicate names. Activation and rollback verify SHA-256 tree digests. Unix executable bits participate in verification. A changing source, changed destination or missing selected save directory can halt an operation. Filesystem hashes establish byte integrity within the observed reads. They do not freeze a concurrently running program or protect against a hostile local user controlling the volume.

## Architecture and website reuse

The Vue/Pinia UI and JSON CLI use the same Rust operations. SQLite changes are additive to the first milestone. Save bytes, filesystem paths, operation receipts and session history stay on the device. Online data is fetched through the existing OmniList backend contract.

The website's local development checkout at commit `057697b762726136a582d6f3c6e76b14be64c3f0` contains relevant work beyond the hosted default branch inspected at `d403a1cc4d7e4b08d44708c39f1a3d59a9bfe85a`.

- The MEVN server separates the game entity from provider source records. Its game routes expose search, detail, updates and authenticated import. Its F95 adapter normalizes a thread ID, supports cached lookup and change checks, and can use a self-hosted indexer. Future account integration should go through those server routes. The desktop caches domain/provider/external-ID references separately from offline media identity and publisher releases. [Game routes](https://github.com/rebelshadowrm/OmniList-MEVN/blob/057697b762726136a582d6f3c6e76b14be64c3f0/server/routes/api/games.js) · [F95 provider](https://github.com/rebelshadowrm/OmniList-MEVN/blob/057697b762726136a582d6f3c6e76b14be64c3f0/server/providers/f95/index.js)
- The Vue client uses Pinia and a configurable theme. The desktop header reuses its default primary color, `#009e90`. The standalone AVN local import generator has folder-title parsing, a review queue and optional online lookups. Its heuristics are candidates for future discovery suggestions. Online lookups, export jobs and website authentication are outside the desktop scan.

## Verification

```sh
cargo test --locked --manifest-path src-tauri/Cargo.toml --no-default-features
cargo clippy --locked --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
npm run build
npm run tauri build -- --bundles nsis -- --locked
```

Use `deb` on Linux or `app` on macOS in place of `nsis`. The GitHub Actions matrix installs platform dependencies, builds and tests the Rust core, packages the app, and runs the package smoke script. The smoke request exits after the bundled frontend successfully opens a temporary SQLite library through native IPC. Run `python tools/smoke_package.py <package>` locally. Windows uses 7-Zip to extract the installer payload. Linux needs a display or xvfb. [Tauri CI prerequisites](https://v2.tauri.app/distribute/pipelines/github/)

Run `python tools/compatibility_sample.py --cli <binary> --limit 6 <library-roots...>` for bounded aggregate diagnostics. The output omits game names, paths, save contents and identifiers. Detailed library output and snapshot previews are private and contain paths.

| Environment | Validation performed locally |
| --- | --- |
| Windows x64 | Native tests, Vue type check and build, Tauri build, NSIS packaging and extracted-package startup through native IPC |
| Ubuntu x64 under WSL | Native headless compilation and tests, including Linux fixture launch, staged update and rollback |
| macOS | Bundle-layout fixture exercised on other hosts. Native build, packaged smoke and interactive play remain unverified |

Thirteen locally distributed packages were recognized in a read-only sample. Eight lacked loose options. Five exposed both loose and compiled options. The sample included Ren'Py 7.3.5 and 7.4.4 engine markers and release layouts with archived scripts. Two packages had a sibling persistent-data directory eligible for manual review. One selected directory produced a verified 71-file snapshot and recovery copy containing persistent data. A separate real package completed verified activation across two Windows volumes, rescan and rollback while preserving its original installation ID. No game assets, paths or save data from these samples are checked in.

Automated fixtures cover detached-child exit, opaque persistent files, interrupted activation, damaged stages, path traversal, copy-out recovery, version rollback, external reassociation and disconnected roots. The 0.2 Windows core suite passed 11 tests. Its Ubuntu core suite passed 10. Two simultaneous Windows fixtures launched detached children and wrote their final persistent state before post-session backup.

A separate Windows smoke test uses the original, SHA-256-pinned Ren'Py 8.3.7 runtime with two controlled releases and a fresh external save profile. Version 1 displayed a dialogue line and wrote a slot. After managed activation, version 2 reported that the line had already been read and the slot could be loaded. Both sessions exited normally and rollback restored version 1. Run it with the headless release CLI and the original SDK ZIP:

```powershell
cargo build --locked --release --manifest-path src-tauri/Cargo.toml --no-default-features --bin omnilist
python tools/renpy_runtime_smoke.py --cli src-tauri/target/release/omnilist.exe --sdk <sdk-zip>
```

The SDK is a test input and is distributed separately. The smoke covers compatible story identifiers and a shared namespace. Real publisher-to-publisher upgrades with changed story identifiers or incompatible save formats still need validation. [Official Ren'Py 8.3.7 SDK and checksums](https://www.renpy.org/release/8.3.7)

## 0.3 verification

The Windows core suite passed 19 tests and the Ubuntu WSL headless suite passed 18. The current CLI also passed the official Ren'Py runtime smoke for a loadable slot, read-dialogue continuity and rollback.

The release CLI rescanned a disposable copy of the existing nine-root library in 14.8 seconds with zero traversal warnings. It preserved all 729 installation IDs and reported 728 independent installations. The embedded Adverse Effect copy remains in the database as platform history. The migrated library loaded in 0.51 seconds. These timings describe the local release build and filesystem cache when measured.

The Windows NSIS package and packaged frontend smoke use a disposable database. The 1,000-installation UI check drives the bundled WebView through its isolated debug endpoint, checks sorting, filtering, long scrolling, bulk move previews and grouping, and records both themes at desktop viewport sizes. The release CLI scanned the synthetic library in about 3 seconds and loaded it in about 0.6 seconds.

```powershell
cargo build --release --locked --manifest-path src-tauri/Cargo.toml --no-default-features --bin omnilist
python tools/library_ui_smoke.py --cli src-tauri/target/release/omnilist.exe --app src-tauri/target/release/omnilist-desktop.exe --output artifacts/0.3.0
python tools/validate_local_library.py --cli src-tauri/target/release/omnilist.exe --database "$env:LOCALAPPDATA/OmniListDesktop/library.sqlite3"
```

The WebView smoke uses Python's websocket-client package. The real-library validator opens the original SQLite database read-only, rescans a temporary copy, and reports anonymous counts. The Rust suite includes migration of an installation whose parsed title changed, and an HTTP contract fixture for catalog links, token refresh and offline cache reuse. The account contract was exercised against a local fixture. Everything IPC could not be reached from the Windows validation session.

ZIP is the supported archive import format. RAR and 7z need a separately validated extraction backend. Optional tray operation, startup launch, external-process recognition and timed provider refresh remain candidates for later work. Linux and macOS packaging retain their existing CI setup. Windows is the native UI validation target for this milestone.


## 0.4 verification

- The Windows headless suite passed 24 tests and the Ubuntu WSL headless suite passed 23. They cover interrupted cleanup, unavailable roots, shared paths, changed save data in quarantine, verified save recovery, and a complete import ? rate ? caught-up ? uninstall ? newer published release ? reinstall flow. The test suite also exercises a 1,000-installation synthetic library, existing migrations, staging and rollback.
- The fresh-profile Ren?Py runtime smoke uses the official 8.3.7 Windows SDK. It recovers a portable snapshot in an isolated application data directory, then checks ordinary slot availability and previously-read dialogue in the game. This covers matching game and story identifiers. Runtime trust prompts and compatibility across unrelated publisher releases remain subject to Ren?Py.
- The 0.4 Windows x64 NSIS payload passed packaged startup, UI-driven replacement and cleanup, recovery preview, and a 1,000-installation light and dark UI run. On the fixture machine, the release CLI took 2.8 seconds to scan and 1.11 seconds to read the resulting library. Screenshots and the installer are local artifacts.
- The real-library report uses a read-only database connection and performs scans on a disposable copy. The local report includes private paths and is excluded from version control.
- The current local OmniList MEVN Companion routes were exercised end to end with an isolated test account and MongoDB. Live public metadata was checked through OmniList?s VNDB route and the upstream Kana API. Live F95 metadata and release checking require an enabled, authorized indexer.
- ZIP is supported for imports. 7z and RAR still require a validated extractor. Cleanup quarantine is managed by OmniList on the original volume. The app can remove it permanently after a separate approval.

```powershell
python tools/renpy_runtime_smoke.py --cli src-tauri/target/release/omnilist.exe --sdk <sdk-zip> --fresh-recovery
node tools/companion_live_smoke.cjs <local-omnilist-mevn-checkout> src-tauri/target/release/omnilist.exe
python tools/reconcile_real_library.py --cli src-tauri/target/release/omnilist.exe --database "$env:LOCALAPPDATA/OmniListDesktop/library.sqlite3" --export-dir <local-import-generator-output> --output artifacts/0.4.0/real-library-reconciliation.md
python tools/cleanup_ui_smoke.py --cli src-tauri/target/release/omnilist.exe --app <extracted-nsis-app> --output artifacts/0.4.0
```

## Scoped discovery and review inbox

Games saved to OmniList in Browser Companion appear in Desktop's **Library → Quick view → OmniList account** after refresh. **Reconcile → Browser inbox** opens that view directly. The shared tracking record has no client provenance, so the account view includes games saved through any OmniList client.

Use **Import a Browser export** in Browser inbox for local review. The `omnilist.game-discovery` v1 importer preserves existing decisions and skips new provider IDs already tracked by an exact account ref. Ambiguous matches stay in review. This fallback works offline with the saved account cache. If unresolved discoveries need to sync later, the shared contract would need an account-private discovery record and decision in the sync feed. Unresolved discoveries have no canonical tracking item to reuse.

**Reconcile → LocalGen export** generates an OmniList Website import file from scanned installations. It uses stored canonical catalog links and verified VNDB or F95 IDs. For an unlinked or renamed game, search the OmniList catalog by title or enter a known provider ID, inspect the exact record and confirm the link. A title search returns candidates for review. Confirming a link stays local and keeps each installation and launch choice. Multiple copies of an established catalog game yield one export row. Unresolved or conflicting games stay in review.

Use **Load LocalGen evidence folder** to read older `omnilist-avn-import*.json` files from the LocalGen `output` folder. Desktop attaches saved hints only when the installation path matches exactly. **Check next 25 games** checks existing provider IDs first through the signed-in OmniList catalog. Older LocalGen IDs, competing references and title or alias results require review. **Save verified links** is reserved for exact results from already confirmed local provider associations. **Review link** accepts a provider and exact ID, or a recognized F95 thread or VNDB game URL. Desktop sends the normalized provider ID and rechecks it when you confirm. Title and optional developer are available for suggestions. Paths, raw URLs, and export files stay on the device.

The LocalGen preview reports available installations, local title groups, and cached account-tracked titles separately. A group that needs review may lack a verified catalog link even if the local scan succeeded. **Reconcile → Matches** collects copies with a confirmed canonical game key. Choose the destination title to group the confirmed copies in one operation. Desktop keeps installation IDs, paths, version overrides and save records, and offers undo from installation details. A source title with separate personal data, tracked records or a preferred installation requires review. Weaker provider hints, aliases and save namespaces show suggestions. Location labels describe same-parent folders and cross-root copies without inferring that a folder represents a story part.

Title suggestions use the Website’s stored titles and aliases. Desktop keeps up to 512 suggestion results in memory per process, scoped by account and origin. Suggestions expire after five minutes and misses after one minute. Provider-ID verification goes directly to the Website. The separate **F95 discovery** panel uses the local F95 session.

**Include folder rating suggestions** is optional. A grade directory must follow `VN -Classic`, `Sandbox`, or `Hybrid` at the start of a library folder. `S` and `_S` suggest 9, `A` 8, `B` 7, `C` 6, and `D` 5. Existing explicit ratings and conflicting grades receive no folder suggestion. The JSON uses the legacy LocalGen v1 wire score to validate the grade. Website v111 decodes the opt-in rating on its 1–10 scale and skips existing tracking on apply. The export contains canonical titles and provider IDs. Install paths, saves, installed versions and the account session stay local.

Select the saved file in Website **Settings → Import and export lists → AVN LocalGen**. Preview, enable folder-grade seeds if desired, and explicitly apply verified matches. Website v113 checks the provider identity and declared OmniList ID. Stale or changed links stay in review and cannot become placeholder titles. Import replay skips existing account entries and preserves their rating and status. The current LocalGen v1 importer accepts optional folder-based rating seeds for newly tracked games. Continue setting status through normal account tracking.

`tools/localgen_smoke.py --matching-gate` exercises the batch and review controls in Desktop, then applies the generated file in Website Settings, checks Desktop readback and replays a duplicate with a disposable account. The signed 0.4.10 package passed current-user install-over from public 0.4.8 and a separate signed updater and external recovery rehearsal. [Isolated Windows verification](https://github.com/rebelshadowrm/OmniList-MEVN/actions/runs/46362435489)

**Settings → Discover games and saves** can use the official portable `es.exe` from the app data `tools` directory or a separately selected download. Desktop checks the helper version and IPC independently, scopes the search to the chosen folder, and verifies candidates on disk. When the helper, IPC or scoped query is unavailable, the preview uses the native walk with the existing path exclusions and limits of six directory levels, 10,000 visited entries and 1,000 accepted candidates. The Everything indexing service can run without a reachable search window. [Official ES download](https://www.voidtools.com/downloads/#cli) · [ES requirements and exit codes](https://www.voidtools.com/support/everything/command_line_interface/)

The ES source is MIT-licensed. Redistribution would have to preserve the applicable license and copyright notice and verify the notices for the exact distributed binary. Desktop leaves the helper as a separate download and does not install or start Everything. [ES license](https://github.com/voidtools/ES/blob/main/LICENSE)

**Storage → Advanced storage review → Preview duplicate or replacement storage** compares two available installations already linked to the same game. Filter by minimum personal rating and choose an in-place comparison or preview a staged copy in a registered root. The volume table shows logical current, incoming, rollback, staging and peak bytes. The fit check compares only additional staging bytes with current free space. Actual allocation can differ because of filesystem compression, hard links and filesystem overhead. Optional hashing can confirm that equal-size trees contain the same paths and bytes. Keep-all, latest-N and logical-budget policies are previews. The current copy is always reserved for rollback. A verified snapshot means the recorded save bytes can be read and checked. Live saves may have changed since backup.

The tiny compression fixtures reduced 8,700 bytes of repeated text to 180 bytes with ZIP. Wrapping that ZIP again increased it to 235 bytes. The high-entropy fixture also grew. Consider compression for demonstrably text-heavy data and measure a small sample first. Leave already compressed and high-entropy files out of savings estimates until measured.

The scoped read-only receipt compares a **fresh** Desktop database using registered subdirectories with the saved LocalGen export and configuration. Exact path and title evidence, catalog provider confidence and release-version evidence are reported separately. An unmatched save namespace indicates save history without a verified installation match. It does not establish that the game was uninstalled.

| CLI request | JSON fields |
| --- | --- |
| `everything_status` | Optional `helper` path |
| `discover_everything` | Folder `path`, optional `helper` |
| `import_browser` | Export `path`, `preview` boolean |
| `browser_inbox` | No fields |
| `browser_decision` | `provider`, `external_id`, `decision` (`linked`, `dismissed`, `pending`), existing `media` for linking |
| `storage_move` | Registered `source` and `destination` folders, 1–100 distinct `installations` IDs. Omit `digest` to preview. Pass the current preview's `digest` to stage its eligible rows. |
| `storage_review` | `current` and `incoming` installation IDs, optional `destination` root, `verify_duplicate`, `policy` (`{"mode":"all"}`, `{"mode":"latest","copies":1}` or `{"mode":"budget","bytes":1073741824}`) |

```powershell
python tools/discovery_receipt.py --cli <cli> --desktop-db <registered-desktop-db> --localgen <localgen-checkout> --everything <official-portable-es.exe> --output artifacts/discovery-milestone/read-only.json
python tools/desktop_discovery_smoke.py --cli <cli> --browser <browser-checkout> --everything <official-portable-es.exe> --output artifacts/discovery-milestone/fixture.json
```

## Installed-version evidence and local catalog resolver

Desktop records verified declarations, probable hints and unresolved installed versions separately. The scanner reads literal Ren’Py `config.version` and the distribution’s bounded `game/cache/build_info.json`. The manifest’s top-level game version comes from the publisher’s configuration. Conflicting literal and packaged declarations stay visible and leave the installed version unresolved. Game-matched About labels, Windows product resources and package or launcher names remain probable. Unity and Godot engine versions have their own label. Godot’s local project version is a probable hint for a sidecar build, where a packed declaration can take precedence. Manual installed versions take priority. [Ren’Py build metadata](https://www.renpy.org/doc/html/build.html) · [Ren’Py distribution source](https://github.com/renpy/renpy/blob/master/launcher/game/distribute.rpy) · [Godot project settings](https://docs.godotengine.org/en/4.3/classes/class_projectsettings.html) · [Windows version resources](https://learn.microsoft.com/en-us/windows/win32/api/winver/nf-winver-verqueryvaluew)

When loose options are absent, Desktop can read top-level plain-text `options.rpy` from conventional RPA 3 archives with a supported protocol-2 data-only index. It checks the index and member bounds, then reads literal name, version and save namespace declarations. Unsupported indexes, compiled scripts and saves stay opaque. Existing runtime logs provide historical evidence. Published releases remain separate and update indicators require a trusted installed or user-confirmed played version. [Ren’Py archive writer](https://github.com/renpy/renpy/blob/master/launcher/game/archiver.rpy)

An uncorroborated `1.0` under Ren’Py’s standard starter-template version comment stays in the evidence list. It does not establish an installed release. Package names can contribute probable version hints when a recognized edition, ancillary walkthrough, revision suffix or chapter label follows the release number. Search also checks local installation and wrapper basenames. Leading punctuation is ignored for sorting, and displayed titles keep their original spelling. Group copies explicitly from **Installations** to show them under one work, with separate launchers, paths and versions. [Ren’Py starter template](https://github.com/renpy/renpy/blob/master/gui/game/options.rpy)

| CLI request | JSON fields |
| --- | --- |
| `version_audit` | Installation directory `path`, optional `packaged_only` to check a shipped manifest and matching loose declarations without probing saves |
| `catalog_resolve` | Loopback `origin`, plus `items` from the shared fixture |
| `wrapper_preview` | `canonical_title`, `omni_list_id`, and optional `provider_aliases` |

In **Overview → Resolve local catalog identity**, connect to the same loopback OmniList origin already signed in under Settings. Desktop sends the active bearer only to that origin, with redirects and proxies disabled. The v1 contract uses `POST /api/companion/catalog/resolve` for at most 25 items. Each item uses a unique `key` and either a title hint or a provider/ID pair, with developer text optional. Providers are case-insensitive. `itch` and `ITCHIO` are equivalent. Only `exact` confirms an OmniList ID. Review `candidates` explicitly and leave `unmatched` unresolved. [Desktop copy of the shared Website fixture](fixtures/catalog-resolve-v1.json)

The wrapper preview returns a local basename built from the canonical title and OmniList ID. Its `omnilist.json` contains `schemaVersion`, `omniListId` and optional, explicitly selected `providerAliases`. It stores no title, account information, paths or versions. The preview creates no directories and changes no installation.

```powershell
python tools/version_audit.py --cli <new-cli> --baseline <disposable-pre-change-scan-db> --legacy-db <prior-desktop-db> --localgen <localgen-checkout> --output artifacts/version-audit/summary.json
python tools/version_alignment_smoke.py --cli <new-cli> --output artifacts/version-audit/fixture.json
node tools/catalog_resolve_live_smoke.cjs <website-checkout> <new-cli>
```

## Account library review

**Library** counts games. **Unlinked to F95** and **No account binding** are independent filters. One game can own several installed copies and several Browser source IDs. **Reconcile → Library review** counts evidence rows and shows how many installations, account records and inbox IDs they represent. Use **Unresolved evidence** to see the reason and next action. Dismissed IDs remain in the inbox for future imports.

After **Refresh account evidence**, choose **Preview account link** for a game with an exact catalog identity. **Add selected game** submits that game with no personal changes. For a bound game, choose **Preview history → Review local history** and check only the values you want to copy. An account change clears the selections and reloads current values. Paths, saves, local notes, folder grades and inferred play stay on this device. Account source claims labeled unverified cannot establish a binding. A partial account or source-claim read cannot establish that a game is missing.

**Updates** lists available copies with their version sources and confidence, recorded play and published versions with freshness. A failed publisher check retains the last known release as stale. Different editions, unknown versions and folder hints require review. See [disposable reconciliation checks](docs/desktop-reconciliation.md) for the fixture counts, integration checks and CLI handoff.

Open **Reconcile → Library review** to compare the durable OmniList account list with local evidence. **Refresh account evidence** reads Companion v1 tracking for the signed-in account. Select a LocalGen `omnilist-avn-import.latest.json` export if available. Add Browser discoveries through the existing **Browser inbox**, then return to the review. Each evidence row gets one classification. The list reports incomplete account coverage and leaves uncertain matches for review.

For Vivaldi, use **Game Inbox → Export mixed v1** to obtain `omnilist-mixed-discovery-v1.omnilist.json`, or use the Browser Companion’s **Settings → Export game discoveries**. The input is `omnilist.game-discovery` version 1 with canonical F95 thread IDs or itch.io project IDs. The scoped tab archive is a separate format. The review reads exported files and existing SQLite observations.

Exact path evidence identifies a recorded installation. Provider IDs and confirmed canonical links can identify an account game. Titles and aliases alone still need review. Release comparisons require comparable version strings and a verified or user-confirmed local baseline or a recorded played version. LocalGen version hints and folder labels appear separately. Grade seeds preview S=9, A=8, B=7, C=6 and D=5 where the grade and local link are clear and no rating is present in the loaded evidence. This toggle writes no ratings. Optional progress notes stay in the local database.

**Reconcile → Play evidence → Check known save folders** reports installed-here, recognized Ren’Py slots, persistent-only data, config-only files, or incomplete coverage separately. It checks filenames and file metadata; save contents stay opaque. Optional local suggestions use **Playing** for recognized, non-shared Ren’Py slots. **Plan to Play** is reserved for confirmed Browser discoveries without installation or save history when the account cache is complete. Existing status and account entries take priority. The preview makes no status changes. On Windows, known Unity company/product and Godot project names can yield engine-default save candidates. Confirm custom or uncertain locations in the installation’s **Saves** section. The existing installation backup workflow supports Ren’Py.

```text
library_review { localgen: optional path, grade_seeds: boolean }
refresh_review_account {}
review_note { media: string, note: string }
```

`tools/library_review_audit.py` copies a read-only SQLite snapshot and writes aggregate counts. The Windows 0.4.3 build, storage setup, one-time migration and signed-in rehearsals are documented in [Windows V1 release](docs/windows-v1-release.md).

Discovery identifies Ren’Py packages using game content as well as runtime markers. Bounded native discovery also identifies Electron packages with unpacked `resources/app/package.json`, Electron runtime files and a matching launcher. Electron ASAR-only distributions and automatic Electron save discovery are outside this scanner's coverage. Detected packages keep separate installation IDs and launch targets. Local replacement requires compatible engine support. The Saves page shows where snapshots are stored and where recovery copies will go.

## Desktop app updates

**Help → Desktop updates** and **Settings → Desktop app updates** show the running app version and the last update’s startup verification. The published Windows installer has the pinned OmniList HTTPS feed and updater public key. Local builds without a configured feed and key disable updates. The separate `updater-pilot` feature is for isolated loopback rehearsal with disposable signing material. [Windows installer and release steps](docs/windows-v1-release.md)

The **Update channel** selector defaults to Stable and remembers an opt-in to Beta on this PC. Switching channels discards the staged offer. Both channels verify the same release signature and offer only newer versions.

**Check for updates** requests release metadata. **Download update** verifies the installer while the library remains usable. **Restart and install** hands the verified package to NSIS after active library operations finish. A regular quit discards the in-memory download. The Tauri updater rejects unsigned, altered and non-newer releases, and verifies that the signature names the offered version. The loopback rehearsal rejects redirects and proxies. It keeps the existing `app.omnilist.desktop` identity and current-user NSIS mode. [Tauri updater](https://v2.tauri.app/plugin/updater/) · [Windows installer](https://v2.tauri.app/distribute/windows-installer/)

```powershell
python tools/app_update_rehearsal.py --cli <headless-cli.exe> --makensis <makensis.exe> --target src-tauri/target/app-update-rehearsal --output artifacts/app-update-rehearsal/summary.json
```

The rehearsal builds signed Tauri NSIS packages with a disposable signing key and drives the real Settings UI with a separate signed NSIS fixture that writes inside its temporary directory. It checks approval and signature rejection, download without closing the app, relaunch after installation, persistence of SQLite and WebView settings, and recovery through an external known-good installer after a signed fixture fails to start. See [Windows app update and recovery](docs/windows-app-update-recovery.md) for the standard installer checks required before enabling a feed.


## Personal pilot build and rehearsal

Run the build commands from the Desktop checkout in Windows PowerShell. These commands build artifacts and exercise an isolated installation. They do not run the standard installer.

```powershell
npm.cmd ci
cargo build --locked --manifest-path src-tauri/Cargo.toml --no-default-features --bin omnilist
npm.cmd run tauri -- build --bundles nsis -- --bin omnilist-desktop --locked
Get-ChildItem src-tauri/target/release/bundle/nsis -Filter '*-setup.exe'
```

The fresh package uses the existing current-user NSIS identity `app.omnilist.desktop`. The following builds a test executable with the same app identity and exercises sign-in, directory setup and migration on a separate Win32 desktop. Use the local Website V1 checkout with its dependencies installed, an existing Edge executable, a local MongoDB binary and an authorized read-only library snapshot containing the migration fixture.

```powershell
$env:CARGO_TARGET_DIR = Join-Path (Get-Location) 'src-tauri/target/onboarding-test'
try {
  npm.cmd run tauri -- build --no-bundle --features updater-pilot -- --bin omnilist-desktop --locked
} finally {
  Remove-Item Env:CARGO_TARGET_DIR
}

$website = '<local OmniList Website V1 checkout>'
$edge = Join-Path ${env:ProgramFiles(x86)} 'Microsoft/Edge/Application/msedge.exe'
$mongo = Join-Path $env:USERPROFILE '.cache/mongodb-binaries/mongod-x64-win32-8.2.6.exe'
python -X utf8 tools/desktop_v1_smoke.py --isolated-desktop --website $website --app src-tauri/target/onboarding-test/release/omnilist-desktop.exe --cli src-tauri/target/debug/omnilist.exe --edge $edge --mongo $mongo --legacy-db '<authorized SQLite snapshot>' --output artifacts/windows-onboarding-0.4.3/website-ui.json
```

The in-place rehearsal uses the freshly built CLI and the Tauri NSIS compiler. It builds signed fixtures 0.4.3 and 0.4.4, then uses a deliberately broken 0.4.5 fixture to exercise external recovery.

```powershell
$makensis = Join-Path $env:LOCALAPPDATA 'tauri/NSIS/makensis.exe'
python -X utf8 tools/app_update_rehearsal.py --cli src-tauri/target/debug/omnilist.exe --makensis $makensis --target src-tauri/target/app-update-rehearsal --output artifacts/device-link/updater-summary.json
```

The scratch fixture uses a loopback-only updater. The normal Windows release uses the production website and a separate signed HTTPS update channel. See the [Windows release guide](docs/windows-v1-release.md) for the public installer and [Windows app update and recovery](docs/windows-app-update-recovery.md) for release and recovery checks.
