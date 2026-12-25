# Desktop reconciliation checks

## First use

1. Back up the Website account and Browser tab archive separately. With Desktop closed, keep a private copy of the relevant profile’s `library.sqlite3` and its SQLite sidecar files. This database holds local installations, decisions and sessions. Leave device credentials, sign-in files and browser profiles out of portable exports.
2. In **Reconcile**, choose a separate save backup destination. For a trusted Ren’Py game, open **Saves → Create verified backup**, then **Preview recovery → Create recovery copy**. Check the slot and persistent files in the separate recovery folder. Preserve the complete snapshot store with its manifests and objects. A Website backup does not contain game files or local saves.
3. In **Browser inbox**, refresh all account evidence, then try a small discovery v1 export. A saved interest can stay unlinked. Review the numeric source ID, edition, each installation and its observed version. Leave unresolved rows for review. In **Library review**, use **Preview account link** and **Add selected game** only for a verified match you want to track.
4. On the game overview, set an account rating. Grade filters use exact scores of S 9, A 8, B 7, C 6 and D 5. Decimal scores and 10 remain distinct. Use **Review local history** to approve particular local values. Check **Verify Website history** against the signed-in owner, including private notes, status, dates and versions. A pending edit remains on this device. Use **Check and resume** after a timeout. On conflict, read the current values before discarding or reselecting anything.
5. Close all game processes. In **Cleanup**, keep Website verification enabled, choose one copy and select **Measure and preview**. Compare the paths, retained copies, save locations and signed history. **Verify backups and quarantine** moves the selected copy on the same drive and frees no space. Restart, then **Restore installation** to the vacant original path. Stop here for a first trial. Keep unverified or shared files in place.
6. Only after a separate decision, review a new quarantine with **Review permanent deletion**. Deletion requires a fresh review and the exact text **PERMANENTLY DELETE**. Any changed evidence requires another review. Reclaimed logical bytes and the change in free space can differ.

For a first install use **Storage → Install a new game from a ZIP**. For an update use the existing game's **Move or update installation**. Inspect the authored title, creator, edition and save mapping before activation. The download and previous installation stay intact. Verify the new release opens and reads the intended saves before considering separate Cleanup approval. **Review rollback** checks the previous files and switches the active path. Shared external save data may need an independent recovery copy. Keep both releases if compatibility is uncertain.

## Earlier reconciliation evidence

The Desktop base was standalone main at `3174a0ae`. Its tree matched `companions/desktop` at MEVN `66c8127c`. The combined overview at `8f80a36` contained an older tree. The integration used Browser `5ebecd1` with the in-progress mixed fixture and Website `e3e716b` with its working-tree services. These are local checks on synthetic data. No release was published.

## Browser handoff

Build the CLI below. Set `OMNILIST_DESKTOP_EXE` to the absolute path of `src-tauri/target/debug/omnilist.exe` under the standalone Desktop checkout. Use a new disposable `--data` directory and `--renpy-save-root` for every independent cohort. The same directory must be used for both imports within a cohort. Keep all local paths out of the receipts.

The Browser fixture `tests/fixtures/browser-discovery.mixed.v1.json` had SHA-256 `f646c652faabde6421291046f815e69744b959f54c329175ca6f0e575905c296`. Five occurrences reduced to four IDs after one duplicate. A clean Desktop import accepted all four, the second added zero, and the review had four evidence rows and zero installations. No game was classified as new while offline. The two-record MEVN fixture is separate. Browser’s `tests/backlog-contracts.mjs` also checked the actual 550-record exporter against the Website parser and Desktop preview. All 300 F95 and 250 itch.io identities were accepted. Importing that exporter output twice in a fresh profile gave 550 review rows, zero installations and zero additions on replay. Every row had a reason and an action. The Desktop audit separately replayed a generated 550-ID corpus with zero duplicates.

## Disposable SQLite

The six-record Desktop fixture comes from Browser's mixed exporter. Its separate test setup assigns known synthetic provider references so that the two providers for one game have independent identity evidence. An identical title on a sequel, two seasons, two aliases competing for one discovery, two copies with their own saves and a save-only work exercise the remaining cases.

| Measure | Original CLI | Updated CLI |
| --- | ---: | ---: |
| Distinct games | 7 | 7 |
| Installed games / save-only games | 6 / 1 | 6 / 1 |
| Installations | 7 | 7 |
| Inbox IDs / additions on replay | 6 / 0 | 6 / 0 |
| Review rows before / after one dismissal | 14 / 13 | 14 / 13 |
| Rows with structured reason and action before dismissal | 0 | 14 |

The 14 rows comprised seven installations, six discoveries and one historical record. Four games had F95 evidence. All seven lacked account bindings in the offline profile. Thirteen rows required an account refresh. One ambiguous alias required comparing two candidates in Browser inbox. Dismissing it retained the decision. Reopening, scanning and importing preserved installation IDs and paths, save ownership, progress and local notes. The Ren’Py backup restored into a recovery directory and matched the original file’s SHA-256. No space reclamation was attempted.

## Windows and Website

The Windows harness builds the current Website client into a temporary copy of its server because a checkout's existing static assets can predate device consent. It runs the real Website API, worker and MongoDB replica set on loopback. Provider responses come from MEVN's fixture. All accounts, browser profiles, installations and saves are synthetic. The normal saved-work smoke also runs against an already prepared sandbox without the optional delayed-response test.

One of two installed games was explicitly added. Its account entry initially had planning status, no rating and no played version. A separate Website edit to rating 6 invalidated the old preview. The UI reloaded 6 and cleared the choices. After explicit approval, the fixture delayed the successful history response by 22 seconds, exceeding Desktop’s 20-second deadline. Retrying the stored approval verified a single event. Restart preserved the same work and tracking ID, rating 8.5, caught-up status and played version 0.9. Switching owners blocked the old session and exposed no first-owner data.

Twenty additional account works exercised refresh batches of 20 and 1. A quota wait and terminal provider failure retained 1.0 as stale. An explicit retry after cooldown displayed 1.1 with installed 1.0 and played 0.9 unchanged. These are test publisher versions. No live publisher freshness was measured.

The first owner's final 22 games comprised 21 bound games and one unbound installation. The 27 review rows comprised two installed copies, five active inbox IDs and 20 additional account entries. One other ID remained dismissed. Of five unresolved rows, one unverified itch.io claim needed source review, one installation needed catalog review, and three discoveries needed local matching. None justified automatic merging. The second owner started empty. Adding 101 synthetic entries crossed the 100-entry sync boundary. Desktop withheld absence classifications pending source review and then matched the Website’s complete set of 101 IDs. The test exercised an unverified claim, but no single game had more than 50 claims.

## Reproduce

The earlier no-bundle Windows pilot included 81 Rust tests. The current run adds owner-bound edits, stale history, optional refresh, ZIP safety and recovery cases.

Use the Desktop root, installed Windows build prerequisites, Node 24, a prepared Website copy with locked dependencies and built public assets, a local MongoDB binary, Vivaldi and the Python dependencies for the Windows smoke. The environment variables below hold local paths. Use an empty sandbox for each run. The tools create temporary profiles. Supply an existing empty scratch directory on a second drive for the cross-volume fixture. No game library or Downloads directory is needed.

```powershell
npm run build
node --test tools/game-filters.test.mjs
python -X utf8 -m unittest discover -s tools -p 'test_f95*.py'
cargo test --manifest-path src-tauri/Cargo.toml --locked --no-default-features --lib
cargo build --locked --manifest-path src-tauri/Cargo.toml --bin omnilist --no-default-features
$env:OMNILIST_DESKTOP_EXE = (Resolve-Path src-tauri/target/debug/omnilist.exe).Path
python -X utf8 tools/desktop_f95_comparison.py $env:OMNILIST_DESKTOP_EXE
python -X utf8 tools/desktop_account_faults.py $env:OMNILIST_DESKTOP_EXE
python -X utf8 tools/desktop_zip_smoke.py $env:OMNILIST_DESKTOP_EXE --second-volume $env:SECOND_VOLUME_SCRATCH
python -X utf8 tools/desktop_review_smoke.py $env:OMNILIST_DESKTOP_EXE --browser-fixture "$env:BROWSER_ROOT/tests/fixtures/browser-discovery.mixed.v1.json"
foreach ($mode in 'recovered','persistent-timeout','cursor-conflict') {
  python -X utf8 tools/companion_sync_timeout_smoke.py $env:OMNILIST_DESKTOP_EXE $mode
}
New-Item -ItemType Directory -Force artifacts/desktop-reconciliation | Out-Null
python -X utf8 tools/window_fixture.py --target artifacts/desktop-reconciliation/target
python -X utf8 tools/desktop_website_fixture.py --prepared --website $env:MEVN_ROOT --mongo $env:MONGOMS_SYSTEM_BINARY --edge $env:VIVALDI_EXE --app artifacts/desktop-reconciliation/target/release/pilot-window.exe --output artifacts/desktop-reconciliation/windows/receipt.json
```

The UI fixture compiles a separate test-only executable from a temporary source copy. Its parent controls a real WebView through private inherited Windows pipes. The product build contains no test bridge. The Website fixture injects a delayed acknowledgement only into a disposable server copy. To build public assets inside that copy from a working Website checkout, omit `--prepared`.

The recovered timeout finished at cursor 1691. Persistent timeout and cursor conflict retained cursor 1689 with incomplete coverage. Each scenario reopened its cache. The supported claim endpoint is fetched on explicit account review, one paginated request sequence per tracked game. A large account may take time. A failure requires refreshing before inferring absence.
