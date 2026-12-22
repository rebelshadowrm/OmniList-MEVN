# Back up and restore an OmniList library

Use **Settings → Library backup → Back up now** while signed in to the Website. Save the JSON in a private location. The download contains personal notes, reading links and observations. It is plaintext. A SHA-256 checksum detects accidental changes, and anyone who can edit the document can recompute it. Only restore backups you trust. Do not send library files to a provider, a support log or a public repository.

## Check a copy

1. Keep the original account intact. In a separate empty test account on a private instance, choose **Restore a library**, select the file and use **Preview restore**. Confirm the signed-in user, counts, public entries, private placeholders and any versions without a matching source record.
2. Confirm the destination and saved visibility settings. **Restore library** rechecks the account, imports in a transaction and compares the result before committing. A nonempty account or conflicting identity blocks restore. A retry of the same file on that account returns the previous result.
3. Sign in again. Compare a rating including zero, status, notes, original dates, a collection, an exact resume and earlier places, a game event and its version, and an ignored interest. Keep the original backup until independent verification succeeds.

The Website needs a transaction-capable database and active account sync. Its owner-only endpoints are `GET /api/library-backup`, a same-origin cookie download at `/api/library-backup/download`, and `POST` to `/preview` and `/restore` under the same base path. The file uses `omnilist.library-backup` version 1 with a 20,000,000-byte limit. Invalid, unsupported or unsafe fields stop the operation. Account and login secrets, device grants, paths, programs and saves are excluded. Check your free text for sensitive information before transfer.

| Tool | Coverage |
| --- | --- |
| List transfer JSON or CSV | Up to 1,000 entries and 5 MB for list exchange. It omits private event streams. |
| Companion account export | Tracking, collections, identities and a sync cursor. The portable backup reuses this snapshot. |
| Library backup | Adds original item timestamps, private source choices, observations, game history and claims, discovery decisions, versions, follow flags and monitoring preferences. Rebuilds owner IDs, tracking IDs and sync revisions. |
| Personal instance backup | `npm run personal -- backup` and `npm run personal -- rehearse <archive>` use Docker and a MongoDB archive for whole-instance recovery. Keep it separate from account imports. |

Restore never contacts providers or creates a public identity from file contents. Already known exact works can be reused. Missing identities become private and may need a new review. The provider IDs and version values travel with the record. Database-only version pointers are kept only for a matching source on the destination work. Missing catalog matches in discovery return to review. Pending jobs, identity-review queues, browser sessions, local permissions and polling timers are separate. Keep an independently verified Browser session archive and a copy of the closed Desktop database, configuration, game files, original downloads and verified save backups. A Website version record cannot prove that any copy is present on disk.

## Transfer between private libraries

**Backup & restore** on the private games page opens the same account tools. Newer version 1 files can also include private game descriptions, links, edits, review and lookup state, inventory evidence without local paths, manual reading places, saved game filters and personal decisions. Use a destination that understands all fields in the file. Keep the original file if an older build rejects it.

For a populated account, back up the destination first. **Preview restore** can offer **Copy selected pages** for up to 50 new private interests or manual reading links at a time. Preview sends the file to that Website. Check the origin and owner before selecting the file. This option skips existing thread IDs and exact reading URLs. Tracked games, ignored or rejected interests, grades, play history, installations, review decisions, queues, filters and permissions are excluded from this copy. Keep both originals. Use the empty-account restore for complete history.

The Website sends the backup, checksum, destination owner ID, explicit confirmation and selected preview keys to `POST /api/library-backup/copy-private`. The server rechecks eligibility and reads the addition back before commit. Repeating the same approved selection returns its receipt. If a selected page changed while the preview was open, reload and preview again.
