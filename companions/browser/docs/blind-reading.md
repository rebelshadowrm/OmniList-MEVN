# A. Blind reading baseline

This is a bounded synthetic integration test. It measures handoff, interpretation of Website decisions and durable owner readback. It cannot estimate identification rates on a personal library. No live input, connector, user sign-in or frontend build is required.

## Run once from the Browser checkout

Use Node 24, Git, the dependencies from both lockfiles, a local mongod executable, OpenSSL and Vivaldi. Point MEVN_ROOT at the Website checkout containing server/tests/fixtures/blindReadingProviders.cjs. On Windows the harness defaults to Git's OpenSSL and the Vivaldi application under LOCALAPPDATA. OMNILIST_TEST_OPENSSL and VIVALDI_EXE can override the executables. Never supply a profile, account or session export.

```powershell
$env:MEVN_ROOT = 'E:\Git\omnilist-reading-recovery'
$env:MONGOMS_SYSTEM_BINARY = "$HOME\.cache\mongodb-binaries\mongod-x64-win32-8.2.6.exe"
$env:MONGOMS_RUNTIME_DOWNLOAD = '0'
npm run test:companion-blind-guards
if ($LASTEXITCODE) { throw 'Guard failure' }
npm run test:reading-blind
```

Use precisely this script for A. The ordinary manifest sign-in smoke and the seeded scale test answer different questions. Leave diagnostic clues unopened until A prints its hash and exits successfully.

1. The harness freezes the fictional reader sample as input.json before loading the connector fixture. It starts a local replica set, mounts the actual Website Express routes and provisions a disposable device directly. A rejects login requests, any preexisting catalog, list item or batch, and external Website fetches. Neither Nuxt nor Vite runs.
2. A headless temporary extension copy uses the loopback Website, test permissions and a 50 ms fixture pacing floor. A local proxy serves the reader pages. The panel enables provider lookup and clicks Settings > Scan & Sync this window on discarded fixture tabs. Website owns search and selection. Its connector boundary returns fictional candidates and controlled errors. No production matcher changes or target records are needed.
3. The harness checks batch outcomes, the stored source, owner inventory and progress against the input. It writes baseline.json exclusively, prints its SHA-256, checks dormant tabs, distinct bindings, observed position, status and exact URL equality, then opens Conflicts to count enabled choices without choosing. Missing checks.json means the run did not pass. The extension copy, profile and database are disposable.
4. Keep the printed pin independently. Keep artifacts/blind-*/ together locally. Only input.json contains the fixture reader URLs. The receipt records equality flags. Never replace a failed run or edit an existing receipt. For B use the Website runbook in shared/companion/v1/local-integration.md with this run's path and pin. B is a separate command.

## Recorded dry run

Browser base `08dd73a56d70616a4906be22d7fe7a5a70e2f5a0`, Website base `141e4ce439dd1f8498455cff0aca710548642b7d`, plus the local test changes. Runner, fixture and matcher file hashes are in baseline.json. Node 24.21.0, Vivaldi 8.3.4191.57, MongoDB 8.2.6.

- Input SHA-256 `39a3ff0378570d20c5df6bde3398f526b0615abb8f5f65179096a9083aa8aa55`.
- Baseline SHA-256 `8e950f4ac9c5235a6288ee668dd3fabaf152a3320cc8ad9c4c9a5303e4f8aefd`. Timings vary on repeat runs.
- 12 occurrences, 11 distinct roots, one repeated position, one controlled 404. No exclusions, unaccounted occurrences, chapter requests during scanning or login requests.
- 3 batches, 10 submitted sources, 10 distinct tracking records, 10 owner-verified observations representing 11 occurrences. All retained planning status and no completed chapter, including the chapterless record. One conflict retained chapter 6 and displayed two enabled edition choices.
- 5 catalog links, 1 conflict, 4 provisional saves. Of the four, one search completed empty, two returned incompatible hits and one was incomplete. A transient unavailable call recovered. Zero persistence failures.
- First stage acknowledged at 399 ms. From scan click to verified summary 5418 ms, through independent row checks 5690 ms. Capture 2871 ms. Summed request durations were 43 ms staging, 594 ms processing and 239 ms owner reads. These overlap. The fixture clock excludes setup, user choice time and actual provider latency.

The guard tests mutate a valid receipt to reject a chapter mismatch and incomplete choices, and reject nonempty initial stores. They are independent of any assisted identification target.
