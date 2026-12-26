# OmniList Browser Companion

An unpacked Chromium extension for Vivaldi. Capture browser tabs into an offline library, resume reading, and review a game backlog. The [OmniList Website](https://github.com/rebelshadowrm/OmniList-MEVN) owns shared catalog matching, account libraries, and cloud sync.

## Use the extension

1. Open `vivaldi://extensions` in Vivaldi, enable **Developer mode**, choose **Load unpacked**, and select [extension/](extension). Open OmniList from the toolbar or the side panel.
2. Use **Library** to browse local titles. Open **Settings ? Private reading sources** to configure a reader from a sample chapter URL. Confirm the series and chapter fields and select which recognized tabs to add.
3. Use **Review reading tabs** to capture a session or import a saved archive. Keep an independent copy of the session JSON and select it in OmniList to verify it. A verified archive retains individual tab occurrences and available group metadata.
4. Choose **Sign in to OmniList** for account features. **Scan & Sync this window** or **Scan & Sync selected tabs** prepares eligible captures and sends them in batches. **Conflicts** shows the edition choices returned by the Website. **Account library** shows saved Website entries.
5. Use **Game Inbox** to review F95 and itch.io discoveries from a window, stack, or archive. Exact source duplicates share a discovery while each occurrence remains archived. Keep-open rules and a verified archive govern the separate cleanup actions.

For an existing unpacked installation, see [updating and rolling back](docs/unpacked-updates.md) before replacing any files.

### Help Desktop identify installed games

Sign in to the same OmniList account in this extension and Desktop. In Desktop, open **Settings → Account & app → F95 connection**. Choose **Sign in to F95** or **Check F95 sign-in**. If this extension is running in the system’s default browser, choose **Use this browser** and allow access to F95. If prompted, open F95, sign in there, return to the approval page and choose **Check sign-in again**. Confirm the member number in Desktop when asked.

The browser runs the lookups. Only the member number, search terms and filtered game results pass through OmniList. Passwords and session cookies stay in the browser. This approval does not import or close tabs. You can stop future requests with **Settings → Stop helping Desktop**. Without the extension, Desktop can sign in to F95 in its own window.

## Project map

| Area | Start here |
| --- | --- |
| Interface and browser lifecycle | [Panel](extension/panel.html), [worker](extension/worker.js), [extension manifest](extension/manifest.json) |
| Local library and recovery | [IndexedDB](extension/core/db.js), [library](extension/core/library.js), [archive](extension/core/archive.js), [portable backup](extension/core/transfer.js) |
| Reading capture and account sync | [Selected-tab job](extension/core/manifest-job.js), [reader URL handling](extension/core/mangak-migration.js), [staged uploads and readback](extension/core/reading-batch.js), [progress updates](extension/core/saved-reading-progress.js) |
| Game review and cleanup | [Game backlog](docs/backlog-preview.md), [keep-open and cleanup](docs/f95-milestone.md), [stable discovery export](docs/game-discovery-v1.md) |
| Website integration | [Sign-in and sync](docs/website-signin.md), [Website source and API](https://github.com/rebelshadowrm/OmniList-MEVN) |
| Development and testing | [Validation and current status](docs/validation.md), [tests](tests) |

Session archives and private reader rules live in the browser. When you explicitly sync reading, OmniList sends the selected metadata, resume URLs, and progress to your Website account. External catalog lookup is optional and runs on the Website using bibliographic metadata.

## Test with a disposable profile

Use Node.js 22 or newer. Installing the extension itself requires no build step.

```powershell
npm ci
npm test
npm run test:vivaldi
```

The Vivaldi runner uses a disposable profile and fixture pages. On Windows, set `VIVALDI_EXE` if Vivaldi is installed outside its usual per-user location. [More test commands and the latest ingestion results](docs/validation.md)
