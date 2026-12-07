# Local Companion integration

Use Node 24, npm and a local MongoDB server executable. Build and run in a disposable checkout of the Website source pin. The Vite build writes to `server/public`, so use a checkout where generated files may be replaced.

```powershell
npm ci
npm --prefix client ci
npm --prefix client run build
$env:MONGOMS_RUNTIME_DOWNLOAD = '0'
$env:MONGOMS_SYSTEM_BINARY = '<absolute path to the installed mongod>'
node server/scripts/companionSandbox.cjs 5197 fixture
```

The launcher starts the real Website and game refresh worker as separate processes on one disposable loopback replica set. It generates fresh signing keys in memory. Use the printed origin, normally `http://127.0.0.1:5197`. The database is created for this run and removed at shutdown. Stop the launcher with Ctrl+C. Use a second port for another independent run. The launcher requires a locally installed `mongod` and never uses the database settings from your normal Website environment.

Create an account at the printed Website origin with a unique `example.test` address and a random test-only password. Use that Website in a disposable browser profile for the ordinary device approval flow. Point the test Desktop or Browser client at the same origin. Sign in independently for each owner when testing isolation. Keep the passwords, device codes and tokens out of logs and handoffs. Use synthetic media, chapter links and history only.

Read `GET /api/companion/v1/capabilities` first. This runtime sets `OMNILIST_COMPANION_ENABLED`, `OMNILIST_SAVED_WORK_V1_ENABLED` and `OMNILIST_COMPANION_GAME_REFRESH_ENABLED` to `1`. Read the active [saved-work schema](saved-work.schema.json) at `GET /api/companion/v1/saved-work.schema.json`.

| Capability | Round trip |
|---|---|
| `savedWork.gameEnrollment` | `POST /api/companion/v1/imports` with `savedWorkRevision:1`, then revised `GET /api/companion/v1/sync?savedWorkRevision=1` and owner `GET /api/companion/v1/tracking/:trackingId/history`. |
| `savedWork.gameTrackingStatuses` includes `caught-up` | Send `caught-up` as an explicit status and confirm it in revised sync. `completed` is distinct. |
| `savedWork.gameRefresh.revision:1` | Explicitly check already tracked canonical games and read the returned Location. See [Desktop game refresh](game-refresh.md). |
| `savedWork.gameSourceClaims.revision:1` | Read the enrolled tracking row's `game-source-claims` pages to verify the owner association while a provider claim is under review. |
| `savedWork.gameLookup.revision:1` | Explicitly request connector lookup on `POST /api/companion/catalog/resolve` with `allowProviders:true` and one game. The sandbox configures F95 by known fixture ID. The Website integration test exercises VNDB title lookup separately. |
| `savedWork.readingBatch` | Submit/process the Browser batch, then compare the returned IDs to the owner inventory and source observations. See [saved works](saved-works.md). |
| `savedWork.readingProgress.revision:1` | Submit a revision-checked observation to an existing Browser source and verify the new resume and event key through owner inventory and history. |
| `savedWork.publicPage` | Open `/works/:mediaId` signed out and read `GET /api/catalog/works/:mediaId`. |

The fixture uses the real F95 adapter against a loopback HTTP server. To acquire a known game, enroll an explicit F95 reference under `domain:"GAME"` with synthetic ID `99101` or `99102` and `allowPublicPlaceholder:true`. It saves version 1.0. For another owner use the returned canonical ID alone as `media:{id}`. Omit personal fields to preserve them. Send `null` only to clear a nullable personal field deliberately. `99101` refreshes to 1.1. For `99102`, the first refresh hits a short quota wait, then a provider failure. An explicit retry after `retryAt` returns 1.1. Use a new disposable run to reset the sequence. A providerless, explicitly requested public game placeholder can exercise `missing-source`. Starting with `5197 disabled` disables F95 for that run. Reading connectors and live provider egress are disabled in both modes.

Use the local command for deterministic route and companion round trips. Full-corpus source extraction and provider access require a separate [authorized capture](reading-replay.md).
