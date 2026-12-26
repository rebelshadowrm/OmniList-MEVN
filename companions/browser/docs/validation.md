# Validation and current status

From the Browser Companion repository root, install development dependencies with `npm ci`. Use Node.js 22 or newer.

| Command | Coverage |
| --- | --- |
| `npm run test:reading-blind` | [Blind reading baseline](blind-reading.md) with disposable Browser and Website, no sign-in and synthetic connectors. |
| `npm test` | Archive verification, IndexedDB migration, reading and game behavior, Website retry and readback, and download isolation. |
| `npm run test:vivaldi` | Synthetic tab capture, import, recovery and game review in a disposable Vivaldi profile. |
| `npm run test:reading-sources` | Reader samples, source permissions and scanning against fixtures. |
| `npm run test:account-only-reopen` | Account-only chapter resume, chapterless series, permission loss and access revocation against a loopback fixture. |
| `npm run test:unpacked-update` | Windows same-path update and portable recovery using disposable profiles. |
| `npm run test:duplicate-cleanup` | Verified archive, duplicate cleanup, and restore with synthetic tabs. |
| `npm run test:reader-navigation` | Exact chapter resume and a decimal next chapter supplied by the reader. |
| `npm run test:settings-layout` | Layout at representative Vivaldi panel widths. |
| `npm run test:mevn` | Optional real Express and disposable MongoDB integration. Point `MEVN_ROOT` at a compatible local Website checkout with dependencies installed. |

Set `VIVALDI_EXE` if the Windows executable is outside the default per-user installation path. Test receipts are written to the ignored `artifacts/` directory. Use a compatible isolated Website fixture for account testing.

## Local pilot with a compatible Website

Check the Website origin and saved-work capabilities before enrolling a device. The disposable runner uses a fresh extension copy, a loopback origin and test-only reader permissions. It does not change an installed extension. The hosted service and native permission prompts need separate verification.

1. Back up the Website account separately. In **Settings → Recovery and cleanup → Library backups and exports**, choose **Export library JSON**. This private device backup contains local records and archives. Sync queued edits separately. Credentials, device permissions, live tab authority, release feed addresses and automatic checks stay on this device. An import previews additions and conflicts and preserves existing entries.
2. Sign in, then choose **Library → Review reading tabs → Capture options and diagnostics → List available tabs**. Pick a few reader tabs, one stack or a window. **Scan & Sync selected tabs** preserves the selection before checking the Website. Keep Vivaldi open for the worker to advance. A restart can resume the frozen selection, but a new browser session needs a new capture for closing. Review **Settings → View import summary** for exact saves, rewritten links, unresolved editions and pending matches. Check **Account library** in a second profile before closing.
3. Use **Game Inbox → Choose open F95 tabs → Save interest** for a private watchlist. Original deep links remain in the archive. **Scan & Sync** can enroll F95 threads as planned games and create public pages. An inbox discovery alone records no installation or play.
4. In **Settings → Open session archives**, choose **Save JSON**, keep the file privately and select it under **Verify or import session JSON**. Test **Restore in new windows** on a small sample. This opens every supported archived page, including duplicates and tabs still open. Expect original web addresses, order, pins and supported groups. History, scroll, logins, hibernation and Vivaldi workspace state are outside the archive.
5. Choose the applicable close action and **List eligible tabs**. Check each pending match separately. Leave unresolved or changed items open. Confirm only after checking the scope and exact list. Examine the cleanup receipt for skipped or interrupted tabs. Duplicate cleanup requires an unchanged survivor and does not establish account recovery.

Optional RSS and Atom checks are off by default. Automatic checks require a followed title, a dedicated public HTTPS feed and device permission. They normally run every six hours while Vivaldi is running, pause on a new item and resume after acknowledgement or supported catch-up evidence. One-minute host pacing, a 30-minute manual interval and error backoff apply. An outstanding feed item does not prove a new installable game version or a completed chapter.

Use `npm run test:pilot-scale` for synthetic cold, warm and same-capture timing with a seeded Website, 700 sleeping reader tabs and preview only. The test-only pacing policy is restricted to loopback. Production reader pacing and external provider limits still apply. The Website's `server/scripts/companionPilot.cjs` invokes `tests/pilot-journey.mjs` with a fresh disposable account for actual closure and two-profile recovery. Use its `--browser-root` override for this checkout. Keep the executable overrides and local MongoDB binary configured as described below.

## December 16, 2026 standalone verification

The [aggregate receipt](import-validation.json) records the tested revisions, timings, and limits. The [mixed v1 sample](../tests/fixtures/browser-discovery.mixed.v1.json) is safe to share. Never attach an actual session, detailed sync receipt, local log or account export to a shared issue.

The final integration ran on Node 24.21.0 with the Website recovery commit 141e4ce and its verified Vite sign-in page. The separate timing run used Node 22.18.0 and Website e3e716b with local changes. The Desktop binary is identified by its digest. Desktop preview does not establish durable Desktop import.

For reproducibility, the Browser tree digest uses sorted repository-relative names from extension, tests and both package files. Hash the file bytes with SHA-256, append the lowercase hex digest to the name with one NUL separator, join records with LF and hash the result. The timing build's Website module digest covers readingCatalog, companionCatalog, readingBatchCatalog, readingBatchProviders and readingResolution in that order, joined with NUL after LF normalization.

### Reproduce

Use Node 22 or later. Run `npm ci`, `npm test` and the commands above from the standalone checkout. For the following integration tests set `MEVN_ROOT` to the compatible local Website with its dependencies installed. Supply a cached MongoDB test binary. The Browser tests use a private temporary extension copy and disposable Vivaldi data, and deny browser downloads. They require OpenSSL from Git for Windows or `OMNILIST_TEST_OPENSSL`. Use `OMNILIST_WEBSITE_PUBLIC` for an existing Vite build containing the CompanionLink sign-in UI if the checkout's server/public build predates that feature. No deployed services or personal account are required.

| Command | Verified scope |
| --- | --- |
| `npm run test:manifest-website` | Real Vivaldi panel, Website consent, Express, MongoDB replica set, owner readback, position and edition choices, two interruptions, second empty profile. |
| `npm run test:manifest-scale` | Same integration with 700 generated reader roots and a prepopulated matching catalog. |
| `npm run test:backlog-consumers` | Set `OMNILIST_DESKTOP_EXE` to the local Desktop CLI. This now checks Website parsing, Desktop preview, isolated apply, restart and replay. Run `npm run test:mevn` for Website draft replay and an explicit account save. |

The small integration uses synthetic HTML and simulates a cooldown at the external provider lookup boundary. A local catalog insert during the cooldown makes the deferred title available afterward. The test replaces the first accepted HTTP 202 response with a 503 and five-second retry instruction, restarts Vivaldi, and checks that the key and batch ID are reused. It restarts again during the provider cooldown. One unavailable reader root succeeds on an explicit retry. A separate worker regression checks the older deferred response without a saved binding. No real provider is contacted. The headless browser continues the Website's actual handoff in a disposable target and pregrants reader permission. Native consent prompts and graphical side-panel layout remain outside this test.

The small test reconciled 62 archived tabs, two excluded tabs, 60 verified occurrences, 58 saved observations, seven sources and eight rows. A host rewrite and redirect preserve the captured query and fragment. The tested account retained its rating, status, completed chapter and separate resume chapter. The chosen chapter in a two-position series survived a new sign-in. One other series has 51 saved positions awaiting one resume decision. All remain accessible on two pages. A separate loopback cleanup fixture restored one deliberately closed synthetic game tab to its exact URL in a new window. The restored archive also included a blue named group. This does not establish exact native workspace, tab focus, stack order or hibernation restoration.

### Scale and timing

The 700-source run took **322.58 seconds**, exceeding the five-minute ceiling by **22.58 seconds**. Timing starts at the panel click after preparation of discarded synthetic tabs and ends after owner verification and the summary query. The test creates lightweight empty documents during preparation. No chapter tabs woke during the scan. The local reader supplied fresh synthetic HTML with 20 ms nominal delay and seven 225 ms responses. It used a loopback-only adaptive 50 ms minimum interval. Live policy remains unchanged. This measures a fresh capture against a populated catalog. Live enrichment and an empty-catalog timing remain unmeasured.

The first stage acknowledged at 2.59 seconds. The final root was served at 318.38 seconds. The 89 uploads, server processing and owner reads overlap capture. Their cumulative HTTP handler times were 1.18, 55.89 and 16.74 seconds respectively. Processing includes the Website comparator and writes. No external enrichment calls were needed. Aggregate wake lateness relative to scheduled work was 230.41 seconds. It can overlap processing and cannot be assigned to one cause from this measurement. Profile worker scheduling and persistence before increasing source traffic. Some smaller tests ran concurrently. The scale run preceded the final stricter missing-event check and UI refinements. The small integration and unit suite covered the updated checks. The scale command used the equivalent direct script invocation with the --scale flag. A stray escaped newline at the end of its JSON was corrected in the writer and the local receipt without changing measurements.

### Historical counts and missing evidence

The unit test builds a synthetic example with the December 10 dimensions. It deliberately repeats three known events, then removes evidence to prove that an absent occurrence or an unverified row remains visible. The historical counts alone cannot establish what happened to the three-observation difference. Older local jobs without the new per-row evidence require separate verification. A continuation or another title with a similar name cannot supply that proof.

## December 10, 2026 ingestion run

A disposable Vivaldi profile submitted **717 tab occurrences** to the isolated Website. The Website accepted **700 distinct sources** and **one continuation row** across **79 batches**. A restart read back all **701 submitted rows** and **714 saved observations**.

The terminal receipt contained **385 linked rows**, **306 deferred rows**, **six review rows**, and **four tentative rows**. Five reviews had two selectable editions. The run ended with lookup work still deferred.

The independent title-only comparison found a qualified candidate in at least one provider's returned results for **592 of 700 sources (84.6%)**. Kitsu returned one candidate for 502 and multiple candidates for 12. MangaUpdates returned one for 331 and multiple for one. MangaUpdates added 78 sources where Kitsu returned none. A non-exhaustive result page leaves some searches inconclusive.

The Browser recovered saved source observations in that run. The Website's remaining deferred lookups are still a limitation for full automatic linking. Production enablement depends on the Website's deployed capabilities.
