OmniList-MEVN
--------------------------------  
Final Solo Project utilizing Mongoose (MongoDB), Express.js, Vue 3(installed with Vite), and Node.js  
This project is a progressive enhancement of my solo projects in the past, and is my most ambitious project to date.

## Project overview

OmniList combines a shared Website with two companion apps. The Website maintains the account, catalog, and saved lists. The Browser Companion captures reading and game activity. The Desktop Companion manages local game installations and connects them to the same account.

| Component | Source and documentation | Responsibilities |
| --- | --- | --- |
| Website | [Express API](server) · [Vue client](client) · [Nuxt app](nuxt-app) | Shared catalog, lists, companion sign-in, discovery, and reconciliation |
| Browser Companion | [Extension source and setup](companions/browser/README.md) | Reading capture, exact resume links, account sync, and review |
| Desktop Companion | [Desktop source and build instructions](companions/desktop/README.md) | Local game discovery, installation management, and account sync |
| Shared API | [Companion V1](shared/companion/v1/README.md) · [Reading batches](shared/companion/v1/reading-batches.md) | Device linking, catalog lookup, saved work, and sync |

In a reading import, the Browser sends captures to the Website in batches. The Website reconciles titles against the catalog, records any conflicts for review, and returns batch status for the Browser to display. On Desktop, local game records can be matched to the Website catalog while installation management remains on the machine.

This review branch brings together the Website saved-work changes and the published Browser and Desktop source checkpoints. The component READMEs document their build requirements and source revisions.

Goals
-------------------------------  
The main goal of the project is allow the user varying customization options within their account. Most notable is the custom theme picker.
The rest of the site will act as a fully functional anime list website, complete with discussions and reviews.  

## Discovery and local-game reconciliation

The maintained application uses Express/Mongoose with shared Vue views in `client/src`, served by Vite or the Nuxt wrappers in `nuxt-app/app`. Signed-in users can open `/discovery` from the navigation.

Upload a saved `omnilist.avn-local-import.v1` export, or paste a JSON array (or `{ "items": [...] }`). A discovery record needs `url`, `sourceUrl`, `threadUrl`, or `threadId` for an F95 thread. A local record needs `path` and a title. Optional explicit thread identity associates that installation with the canonical source; lookup candidates alone never establish a match. The importer accepts up to 5,000 records, 30 KB per record, and a 14 MB file in the UI. Invalid rows remain visible and are skipped when applying valid rows.

1. Preview the input and inspect duplicate, existing, invalid, and unresolved counts. Preview persists a resumable draft but does not change the catalog, observations, or library. Save its import ID to resume after navigation or interruption.
2. Apply observations. F95 domain/slug/page/query variations resolve to a stable thread ID and the existing shared catalog/source records. A Windows installation path identifies an installation; different paths remain separate. Duplicate evidence is retained without duplicate observations. Reapply the same import ID to recover from a partial write.
3. Confirm or reject title suggestions, or enter a thread URL/ID manually. Normalized title matches are review suggestions, including ambiguous same-title releases. A changed thread ID is a separate identity until reviewed; no network redirects or thread merges are inferred. Original source URLs remain in provenance. Imports never replace manual or rejected decisions. Revision checks reject stale edits.
4. Use discovered/watchlist/installed/ignored states independently of the personal library's play status. Add a matched observation to the library explicitly, then use the existing game page to edit personal fields. Adding an existing game preserves all its current fields. Original scores/tiers/notes/versions and later snapshots remain visible in provenance; external scores are not converted into another rating scale. Sorting prioritizes existing library ratings, then original scores. Filters cover state, match decision, title, and path.

Observations and import drafts are owner-scoped. They reference `catalogEntities`/`entitySources`, which remain the canonical media identity, and `listItems` remains the personal library. Raw installation paths are never opened, scanned, modified, or deleted by this feature. An import performs no network acquisition or media download.

`Check updates` uses the existing durable source-refresh queue and preserves the last successful metadata on failures. F95 is disabled by default. An operator must approve/configure an existing `F95_PROVIDER` adapter (`checker-cache` or `self-hosted`, with `F95_INDEXER_URL`) and run `npm run worker:games` before checks can acquire metadata. This feature does not configure credentials, enable authenticated scraping, or verify a live provider. Different version labels are reported for review, without guessing chronological order or release-channel compatibility. Manga identities and source-update connectors are a separate extension; the current importer accepts local games and F95 observations only.

### Isolated verification

Use Node 24 and install dependencies at the root, `client`, and `nuxt-app`.

```powershell
npm run test:server
npm run test:client
npm --prefix client run typecheck
npm --prefix nuxt-app run typecheck
node server/scripts/discoveryPreview.js --verify C:\path\to\saved-export.json
```

The verifier imports into a new isolated MongoDB instance, repeats the import, prints exact before/after/evidence counts, and stops. It never loads `.env` or connects to the application database. MongoDB Memory Server needs a cached MongoDB binary or permission to download its test binary.

For a local browser journey, run `node server/scripts/discoveryPreview.js`, then `npm --prefix client run dev -- --host 127.0.0.1` in another terminal. Visit `http://127.0.0.1:5173/discovery`. This development-only harness provides a local test session and isolated database on port 5000; data survives navigation but lasts only until the harness stops. Do not run the harness on a production server. Preview two differently named URLs for the same thread and two same-title threads plus a local path, apply, confirm/reject a suggestion, add to library, reload, and filter manual/unresolved matches. Use the saved import ID to resume. The application itself persists these records in its configured MongoDB database.
