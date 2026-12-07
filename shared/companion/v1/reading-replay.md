# Frozen reading acceptance

The Website connector tape records the external HTTP boundary. Use the normal extension and Website entry points for extraction, staging, matching, persistence and owner readback.

Keep these inputs together under a private capture revision:

- The original ordered tab manifest with its SHA-256 and one accounting ID per raw input.
- The Browser recording with request URL and method, redirect hops, final URL, timing, and complete available HTML or embedded-data bytes. Mark any opaque or missing body explicitly.
- The Website connector tape, the reader and connector access plan, and hashes for the Website, extension and both recordings.
- A separate oracle retained outside both processes. Compare the oracle with saved identities and review choices only after processing finishes.

## Website capture

`server/scripts/readingConnectorTape.cjs` exports `startRecording(file, guardedFetch, {maxRequests})`. Call it in the newly approved capture harness after configuring its existing network guard and before importing Website provider modules. Pass that guard as `guardedFetch`. Keep its provider permissions, pacing, total budget and cooldowns in force. The tape has an independent limit of 1,000 requests and 128 MiB. Create a new private file for each capture revision.

The JSONL header names `omnilist.reading-connector-http.v1`. Rows record a sequence number, exact method/URL/JSON body, request digest, start/end times, status and the headers relevant to client behavior. Response entity bytes as seen by Fetch are recorded in Base64 with their SHA-256. The recorder rejects credentialed requests and does not retain response cookies. It records transport failures, unavailable bodies and truncated responses explicitly. Preserve the finished file byte-for-byte and generate its SHA-256 after all requests complete.

## Website replay

Launch the normal Website against an isolated `127.0.0.1` replica set with a database name matching `omnilist_*disposable*`, fresh test accounts and the captured connector order. The replay preload rejects other database targets and disables outbound fallback.

```powershell
$env:HOST = '127.0.0.1'
$env:OMNILIST_READING_CONNECTOR_TAPE = '<private sealed JSONL file>'
$env:OMNILIST_READING_CONNECTOR_TAPE_SHA256 = '<verified SHA-256>'
node --require ./server/scripts/replayReadingConnectorTape.cjs server/index.js
```

Exact request keys replay their recorded occurrences in order. An unrecorded allowed request returns `fixture_missing`. An incomplete response returns `fixture_incomplete`. The real batch resolver persists these as deferred with incomplete resolution. Preserve the previous capture and version any separately approved acquisition of missing bytes. A successful empty response must be present in the tape.

Publish counts separately for raw tabs, captured source keys, and frozen work groups. For each supported work, verify the automatic identity or each actionable choice against the oracle, then verify durable owner tracking and progress through the normal client. Count omitted, wrong, deferred and unverified results as failures of known-corpus acceptance. Keep unknown-placeholder fixtures separate. Record live source, queue, connector, save and readback timing separately from replay timing.
