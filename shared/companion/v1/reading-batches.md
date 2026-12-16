# Staged reading sync

The Browser submits the whole capture batch to the Website. The Website owns matching, account writes, and review. A Browser device can resume a staged batch after reconnecting, including from a different active Browser device on the same account.

All requests use the scoped `omnilist-browser` bearer. Paths below are relative to `/api/companion/v1/reading-batches`. Responses use `Cache-Control: private, no-store`.

| Method and path | Purpose |
| --- | --- |
| `POST /` | Stage the whole batch with an `Idempotency-Key` header. Returns 202 and a batch receipt. |
| `GET /:batchId?offset=0` | Read batch status and up to 50 source outcomes in submission order. Follow `nextOffset` to read the rest. |
| `POST /:batchId/process` | Examine up to 30 eligible captures within the existing request time budget. Only the first three eligible captures may use providers. Later captures advance when the Website can decide them locally. Repeat while `remaining` is nonzero. Honor `retryAt` if all remaining captures are deferred. |
| `GET /:batchId/sources/:sourceKey` | Read the original private staged capture and its current outcome. Saved sources are also available through the reading inventory API by tracking ID. |
| `POST /:batchId/review` | Submit `{"sourceKey":"…","choiceId":"…"}` from a review outcome. Use `keep-private` to keep the private record. |

The stage request takes `application/json`, at most 4 MiB and 1,000 distinct captures. The request key is scoped to the account. Reusing a key with different normalized content returns 409. Account IDs, candidate IDs, and external provider IDs are not accepted in a capture.

```json
{
  "allowProviders": true,
  "captures": [{
    "sourceKey": "61e47f4a17a92b0f269b918e6ac61a8c4060e20dd038989a74cca20e872672210",
    "title": "Example Comic",
    "aliases": ["Alternate Public Title"],
    "creators": [{"name": "Example Creator", "role": "writer"}],
    "synopsis": "A public description of the comic.",
    "medium": "MANGA",
    "source": {
      "resumeUrl": "https://reader.example.test/series/example/chapter/12.5",
      "series": "example",
      "chapterPattern": "^/series/([^/]+)/chapter/([^/]+)$"
    },
    "progress": {
      "completedChapter": "12",
      "resumeChapter": "12.5",
      "observedAt": "2026-12-04T20:30:00.000Z"
    }
  }]
}
```

`allowProviders` is an optional batch-wide opt-in to send public title strings to permitted connectors. Each capture requires `sourceKey` (64 lowercase hex characters), `title`, and `source.resumeUrl` (the exact observed HTTPS URL). Aliases, role-aware creators, synopsis, and `medium` (`MANGA`, `MANHWA`, `MANHUA`, or `WEBCOMIC`) are optional. The [saved-work schema](saved-work.schema.json) bounds individual metadata values and the batch transport bounds their total size. The optional source series and chapter pattern are stored when they reproduce the observed chapter under the Website's recognized pattern rules. The exact URL is always kept. The Website does not request reader URLs or infer chapters.

The receipt contains `batchId`, `state`, `total`, `remaining`, `counts`, `outcomes`, `nextOffset` when needed, and `retryAt` when all outstanding captures are waiting. Each outcome has a `sourceKey` and a state of `queued`, `deferred`, `linked`, `tentative`, or `review`. Saved outcomes include the Website `mediaId` and account `trackingId`. Review choices include opaque `choiceId` values and available edition details. The review call returns the updated outcome, with the selected tracking and media IDs. The batch reaches `complete` once each capture is linked or has a private review outcome. Review remains available after completion. If a stored choice has changed in the catalog, the review call returns 409. Stage a fresh batch to look for current choices. A deferred capture retains its input and becomes eligible again at `retryAt`. A concurrent processing request returns the current receipt. Work whose lease expires can be resumed.

The Website checks its own catalog first, then eligible configured connectors. In each search, a sole eligible exact title match in the requested medium can be saved without creator corroboration. Alternate titles recover missing title matches, and existing aliases and role-specific credits help narrow multiple candidates. Explicitly mixed publication scope or distinct credited works can still require review. Connector queries contain only a public title or alias. Sources, observations, progress, and account fields stay private. Existing list progress and ratings are preserved when a capture attaches to an already tracked edition.

Each connector receives the main title first. A single qualified match can settle immediately. The Website narrows multiple title matches using the available edition evidence and returns any remaining conflict choices. When the main title produces no qualified match, the Website combines eligible matches across alternate titles before moving to the next connector. A non-exhaustive search page still contributes matches. If the connector chain yields no qualified match and some evidence was incomplete, the capture can finish with a saved `tentative` outcome and `incomplete` resolution. This preserves the reading state and lets later batches proceed.

The Website configuration `OMNILIST_READING_BATCH_PROVIDERS` selects the permitted fallback connectors in order from `KITSU,MANGAUPDATES`. The default is empty. For deployments with specific AniList permission, `OMNILIST_READING_BATCH_ANILIST_AUTHORIZED=1` puts AniList first. AniList's published terms otherwise prohibit use by competing tracking services. Clients can request lookup using the installed policy and cannot select connectors. [AniList API terms](https://docs.anilist.co/guide/terms-of-use)

With [saved-work revision 1](saved-works.md), an exhausted search with no eligible match saves a public **Details under review** page and owner tracking. Its `tentative` outcome has a saved work/tracking binding and a `no-match` resolution. A disabled, throttled, or unavailable provider can also leave a saved page while resolution is pending. That outcome is deferred and does not establish absence. With legacy batches, a deferred capture retains its private input for retry, and a tentative save remains owner-scoped. An empty configured list after opt-in defers with reason `providers-disabled`.

The Website’s **Admin → Reading Review** queue receives tentative entries after the Website catalog misses and every enabled connector explicitly returns zero results for the searched titles. Unavailable, disabled, unrequested, ambiguous, or inconclusive searches stay outside the maintainer queue. The reader can edit their private entry and use its saved resume while the review is pending. Enrollment is automatic for newly processed captures with explicit empty responses.

Administrator Website sessions can list reviews at `GET /api/admin/reading-review` and read one at `GET /api/admin/reading-review/:id`. The list accepts `state=pending|reviewed|linked|superseded` and an optional `after` cursor from the previous page's `next` value. Review responses expose the title, aliases, medium, completed providers, and decision. Owner identifiers, tracking identifiers, source URLs, progress, and source patterns stay private.

`POST /api/admin/reading-review/:id` accepts `{"action":"review"}` or `{"action":"link","canonicalId":"…"}`. Repeating the same decision returns the stored result. A link requires an existing shared comic with a matching title or alias. It keeps the same private tracking row and its reading data and creates no public work. When the reader already tracks the target or has a separate saved edition-bound resume, linking returns 409 and preserves the original records. Reader conflict choices continue through the batch review endpoint.
