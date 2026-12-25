# Browser and API validation

Verified on Windows in Vivaldi 8.3.4191.47 with disposable profiles. The personal browser profile and its tabs were left alone. The extension uses the documented Chromium tabs, tabGroups and side panel APIs. [Vivaldi 8.3 changelog](https://vivaldi.com/changelog-vivaldi-browser-8-3/) · [Chromium Tab Groups API](https://developer.chrome.com/docs/extensions/reference/api/tabGroups) · [Vivaldi Tab Stacks](https://help.vivaldi.com/desktop/tabs/tab-stacks/)

## Results

| Check | Result |
| --- | --- |
| Native stack diagnostic | A stack created and named through the Vivaldi UI exposed its title, two members, teal/cyan color, collapsed flag and window. The extension still saw both members and the group after switching away from their workspace. The API identifies the window and stack. Workspace name and membership are unavailable as structured fields. |
| Hibernated page | A discarded member retained its URL and group association. Vivaldi returned a replacement tab ID when discarding it. The diagnostic and capture did not activate it. |
| Session preservation | Downloaded the versioned JSON to disk and selected that file to verify it. Both instances of the same chapter URL remained in the archive. The ingest produced four titles and preserved the named collection. |
| Restoration | Restored five web tabs, duplicate occurrences, a pinned tab and native group metadata in the disposable profile. The internal start page remained in JSON. |
| Exact cleanup | Verified archive and populated collection required. The preview showed both stack members. Declining kept both tabs. Approving closed both in the disposable profile. A window cleanup skipped a tab that navigated after preview and excluded a pinned tab. |
| Reading | Reopened a title from the library after removing its test tabs. Observed the current chapter and completed only after scrolling to the fixture's end marker. Saved fractional chapter 11.5 to IndexedDB. Core tests cover stale events, split and special identifiers, and manual corrections. |
| Volume | Ingested 5,000 synthetic tab records with duplicates and verified backup and recovery with 10,000 records. Vivaldi also opened a 10,000-title collection with 31 mounted series rows in the test viewport. |
| Durability | Started the Vivaldi panel offline, observed natural MV3 worker shutdown and wake, restarted the browser, then changed the fixture extension version from 0.0.9 to 0.1.0 and recovered the entries and reading progress. A version 1 IndexedDB fixture also migrated to schema version 3. |

The fixture used local HTTP pages and a temporary loopback-only host grant for the reader. The installed extension requests permission when a reading host is explicitly enabled. The test runner uses DevTools for inputs in its isolated browser and does not move the system cursor. The test does not measure coverage in the user's approximately 1,300-tab profile. The installed diagnostic can compare that profile's actual stack and tab counts before any cleanup.

The standalone recovery converter independently read the browser-exported file and produced a named bookmark folder containing both duplicate URL rows.

[Vivaldi acceptance receipt](../artifacts/vivaldi-results.json) · [Core test output](../artifacts/core-results.tap) · [Native side panel](../artifacts/vivaldi-side-panel.png) · [Archive review](../artifacts/vivaldi-import.png) · [Cleanup preview](../artifacts/vivaldi-cleanup-preview.png)

## Account contract

Inspected the local `E:\Git\omnilist-mevn` checkout on `feat/discovery-reconciliation`, whose HEAD was `057697b762726136a582d6f3c6e76b14be64c3f0`. Its working tree includes the newer companion contract under `shared/companion/v1` and routes under `server/routes/api/companion.js`. The adapter targets those working-tree routes. A deployment must include the companion contract before it can synchronize. The local reading library and progress continue to operate offline.

- Login and refresh go through Express. Session credentials are in Chrome session storage. Sync uses `/api/companion/v1/imports`, `/mutations`, `/catalog/match` and cursor-based `/sync`. The extension communicates with Express over HTTP. The server owns database access.
- The queued operation persists its idempotency key and exact body across retries. Writes use the revision returned by the website. A 409 keeps edits queued and offers a deliberate conflict resolution. Resume and completed chapter identifiers use the API's string fields, with numeric progress when representable.
- A disposable Express and MongoDB replica-set test covered login, import of a private provisional identity, nonnumeric chapters, default exclusion of private URLs, conflicting edits, conflict recovery and collection synchronization in both directions. The local MEVN checkout's eight upstream companion tests passed separately. [MEVN client test output](../artifacts/mevn-client-results.txt)

## Architecture references

MALSync separates site-specific integration, provider-backed list sync and release handling. Checkpoint demonstrates a compact local reading library with browser storage and a side panel. OmniList uses independently written URL adapters, a per-host foreground reader, IndexedDB, and the existing OmniList account API. No third-party source code or site content is bundled. [MALSync architecture](https://github.com/MALSync/MALSync/tree/master/src) · [MALSync license](https://github.com/MALSync/MALSync/blob/master/LICENSE) · [Checkpoint architecture](https://github.com/elghaied/checkpoint/tree/main/src) · [Checkpoint license](https://github.com/elghaied/checkpoint/blob/main/LICENSE)

## Reproduce

Run `npm ci`, then `npm test` and `npm run test:vivaldi`. Set `VIVALDI_EXE` if Vivaldi is installed outside the normal Windows per-user path. The current runner uses a new headless profile and writes the F95 milestone receipt. The screenshots and older receipt above record the preceding Vivaldi UI milestone. [Current headless workflow and results](f95-milestone.md)

For the optional real API test, install the MEVN checkout's dependencies, set `MEVN_ROOT` to that checkout and run `npm run test:mevn`. The test starts the Express routes on loopback and supplies a disposable MongoDB data directory. Its test account and credentials belong to that instance.
