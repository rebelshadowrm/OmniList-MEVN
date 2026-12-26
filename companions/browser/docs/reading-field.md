# Fresh reading ingestion on loopback

Use the Browser and Website recovery trees together with the current local changes. The field test uses the saved URL-only tab projection, headless Vivaldi with an isolated user-data directory, the actual Scan & Sync this window button, the Website's Express API, and a temporary Mongo replica set. No new login is needed. The harness provisions a scoped disposable owner/device on loopback and checks normal refresh. UI permission prompts, website login, deployed hosts and Nuxt rendering are outside this test.

## Gates

1. Use Node 24, both sets of installed dependencies and a local mongod. Set MEVN_ROOT, MONGOMS_SYSTEM_BINARY and MONGOMS_RUNTIME_DOWNLOAD as in [the synthetic control](blind-reading.md). Set OMNILIST_WINDOW to the private projection directory holding session.private.json, preflight.json and the previously approved run93/reader-policy.json.
2. In the Website tree run `node --test server/tests/readingBatch.test.js` for synthetic connector responses, owner visibility, two choices, recovery, merge, correction and reimport. In Browser run `npm run test:reading-blind` for the small synthetic UI control and `node --test tests/reading-field-report.test.mjs` for counting. Never send either fixture as the real window.
3. Optional offline preparation uses `node tests/reading-field.mjs --preflight`. It verifies projection checksum and counts, empty stores and exact discarded URLs with all external access denied. A run creates its own directory under ignored artifacts/. No other run should be active.
4. Only for an authorized live pass, confirm source and connector access and the approved pacing file. Run **once** from the Browser repo with `node tests/reading-field.mjs --live`. A new directory is printed. It never resumes from old results, imports diagnostic files or selects editions. No installed extension files are modified.
5. Inspect progress.json and first.json. Only fresh HTML at a validated series root is eligible. Rewriting, redirect checks, batching, observation deduplication, server retries, receipt validation and owner event readback use the application code. The reader has a one-second minimum interval and one active fetch. Kitsu and MangaUpdates have two- and three-second minimum intervals respectively. Limits on one host never license more traffic on another. Each connector receives a public search term only.
6. A file named `stop` in this run directory signals cancellation. Hard limits, missing early upload or verification, absent terminal responses and sustained failures stop the attempt. Review stopped.json and error.private.json locally. No restart is automatic. Fix procedure before starting a different attempt. An individual capture error is separate from a provider miss.

## Evidence

- plan.json records the empty stores, versions, input digest, policy and loopback origin. dormant.json records offline setup. stage.jsonl records accepted batches. Times start at the scan click. Preparation time is separate. Summed process and owner read durations overlap scanning.
- A deferred row with verified owner data still needs catalog processing. firstVerified is the first observed owner proof, and firstVerifiedTerminal is the first observed proof with a final Website disposition. The progress observer samples independently of requests.
- sealed.private.json records the Website outcomes. seal.json binds its digest. Only after freezing, readback.private.json captures the extension's per-occurrence receipt. result.json reports completion, sources, rows, observations, catalog states, choices and verification. Inspect the exact completion flag and counts rather than inferring success from a process exit or a public page.
- diagnosis.private.json groups the cases outside one link or two to four choices. It uses the recorded Website queries and returned candidates. The trace records incoming provider states including cached, partial and unavailable calls. Local-only selection and connector calls are distinct. A partial search cannot prove absence. Separate enrichment tests or later proposals never count as blind automatic results.
- Keep the whole directory private. Never share raw diagnostic files, logs or source observations. The disposable browser and database are removed on normal exit. Receipts remain local. No tab cleanup actions are invoked.

## Current landing pages and timing

A short MangaK handle can now redirect to a series page at `/titles/<ID>-<slug>`. Accept only a same-host series destination and require agreement with the page's own ID, slug and URL. Keep the short validated handle for the existing Website source schema. Never guess an episode ID. The loopback policy allows one additional counted request per newly observed tagged destination, separately bounded by the initial root count. It leaves spacing, retries and concurrency unchanged. Both legs take a pacing slot. Count initial roots separately from checked URLs and do not treat both ends of a redirect as two saved titles.

## Offline follow-up

When result.json exists, run `node tests/review-field.mjs <private-run-directory> <public-snapshot-directory>`. This separate tool checks the final seal and connector trace digests before opening the local MangaBaka edition fingerprints and Dec 2 MangaUpdates edition snapshots. It also checks the Browser batch/source proof against the Website IDs. It never calls the API or changes any library. Keep outputs under ignored artifacts. The summary is retrospective.json. retrospective.private.json lists the held titles with reasons, questions still open, normalized overlapping names, provider IDs and matching credits where available. It also lists unverified occurrences by index. No private URLs are needed for this analysis.

A snapshot lead can point to a missed query or an alternate database worth checking. A matching spelling can also describe a different work. Overlap and credit counts are diagnostic only. A missing snapshot record does not prove a provider has no listing. Do not combine counts across databases or add them to the blind result.


## After the baseline

Read review.private.txt for the per-title list. For a separate diagnostic use `node tests/review-details.mjs <private-run-directory> <public-snapshot-directory>` with MEVN_ROOT still set. It requires a complete seal and retrospective. It selects public MangaUpdates IDs from the observed search summaries first, then streams the local edition snapshot and tests full-record aliases. For oversized conflicts it reconstructs only logged exact alias edges. It cannot reconstruct unrecorded credits. detail-check.json and detail-check.private.json are counterfactual evidence only. No personal entries or catalog pages change.

A future, separately authorized field run may use `--live --associated` to opt the local Website into bounded MangaUpdates detail requests. The original live pass ran without that option. The Website switch is OMNILIST_READING_BATCH_MANGAUPDATES_DETAILS=1. The same connector cooldown, HTTP gate and per-ID verification apply. The selector looks at up to four returned serial IDs on an unresolved search, or up to four recurring IDs when more were returned. It skips an oversized tie. Frequency alone never authorizes a link.

Use the saved binding and distinct media IDs for linked-work counts. In the earlier Website build connector-backed pages could omit the explicit workState field, with the public binding defaulting to identified. Temporary pages could survive a delayed success. Neither a raw count of catalog documents nor a count of the explicit field measures linked works.


## Rechecking incomplete searches

The optional local Website catalog is configured using the two OMNILIST_MANGABAKA environment variables documented in the Website local integration guide. Use `--catalog-index` on a separately authorized field run to put that catalog last. No live connector traffic is needed for the diagnostic below.

Run `node tests/reading-cascade.mjs <sealed-run-directory> <new-empty-output-directory>` with MEVN_ROOT, the pinned local index settings and the cached MongoDB binary configured. The isolated Website processes the saved unresolved title, alias and creator inputs against normalized Kitsu and MangaUpdates search summaries. It repeats that cycle with the real local MangaBaka index enabled. Synthetic private URLs preserve the recorded position labels. This cannot reproduce omitted raw provider fields, past site decisions or the original browser navigation. No user sign-in or installed extension is involved. It checks owner readback, private visibility, status, position, original page and tracking IDs, duplicate counts and same-key replay.

The aggregate receipt is cascade.json. Keep cascade.private.json private. An automatic match in this diagnostic is independent of the earlier frozen totals. Inspect weaker alias-only matches before interpreting coverage as accuracy.
