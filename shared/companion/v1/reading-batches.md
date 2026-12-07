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

`allowProviders` is an optional batch-wide opt-in to send public title strings to permitted connectors. Each capture requires `sourceKey` (64 lowercase hex characters), `title`, and `source.resumeUrl` (the exact observed HTTPS URL). Up to four aliases and eight role-aware creators are optional, along with a synopsis and `medium` (`MANGA`, `MANHWA`, `MANHUA`, or `WEBCOMIC`). The optional source series and chapter pattern are stored when they reproduce the observed chapter under the Website's recognized pattern rules. The exact URL is always kept. The Website does not request reader URLs or infer chapters.

The receipt contains `batchId`, `state`, `total`, `remaining`, `counts`, `outcomes`, `nextOffset` when needed, and `retryAt` when all outstanding captures are waiting. Each outcome has a `sourceKey` and a state of `queued`, `deferred`, `linked`, `tentative`, or `review`. Saved outcomes include the Website `mediaId` and account `trackingId`. Review choices include opaque `choiceId` values and available edition details. The review call returns the updated outcome, with the selected tracking and media IDs. The batch reaches `complete` once each capture is linked or has a private review outcome. Review remains available after completion. If a stored choice has changed in the catalog, the review call returns 409. Stage a fresh batch to look for current choices. A deferred capture retains its input and becomes eligible again at `retryAt`. A concurrent processing request returns the current receipt. Work whose lease expires can be resumed.

Website catalog hits use public edition metadata. Connector lookups send only a title or alias, and a connector match contributes attributed provider metadata to a shared page. Sources, observations, progress, and account fields stay private. Tentative and unresolved records are visible only to the owner. Existing list progress and ratings are preserved when a capture attaches to an already tracked edition.

The Website configuration `OMNILIST_READING_BATCH_PROVIDERS` selects the permitted fallback connectors in order from `KITSU,MANGAUPDATES`. The default is empty. For deployments with specific AniList permission, `OMNILIST_READING_BATCH_ANILIST_AUTHORIZED=1` puts AniList first. AniList's published terms otherwise prohibit use by competing tracking services. Clients can request lookup using the installed policy and cannot select connectors. [AniList API terms](https://docs.anilist.co/guide/terms-of-use)

If a batch requests provider lookup and the Website catalog misses, an empty configured provider list returns `deferred` with reason `providers-disabled`. Provider throttling and unavailability also defer the row. The staged source and progress remain owner-readable, and those outcomes do not create tracking, catalog, or maintainer records. A batch that leaves provider lookup off can still save a private entry with reason `providers-not-requested`.

The Website’s **Admin → Reading Review** queue receives tentative entries after the Website catalog misses and every enabled connector explicitly returns zero results for the searched titles. Unavailable, disabled, unrequested, ambiguous, or inconclusive searches stay outside the maintainer queue. The reader can edit their private entry and use its saved resume while the review is pending. Enrollment is automatic for newly processed captures with explicit empty responses.

Administrator Website sessions can list reviews at `GET /api/admin/reading-review` and read one at `GET /api/admin/reading-review/:id`. The list accepts `state=pending|reviewed|linked|superseded` and an optional `after` cursor from the previous page's `next` value. Review responses expose the title, aliases, medium, completed providers, and decision. Owner identifiers, tracking identifiers, source URLs, progress, and source patterns stay private.

`POST /api/admin/reading-review/:id` accepts `{"action":"review"}` or `{"action":"link","canonicalId":"…"}`. Repeating the same decision returns the stored result. A link requires an existing shared comic with a matching title or alias. It keeps the same private tracking row and its reading data and creates no public work. When the reader already tracks the target or has a separate saved edition-bound resume, linking returns 409 and preserves the original records. Reader conflict choices continue through the batch review endpoint.
