# OmniList Browser Companion

[Update the unpacked extension and back up your library](docs/unpacked-updates.md)

OmniList is an unpacked Chromium extension for turning browser tabs into a searchable offline library. Install it in Vivaldi 8.3 or later by opening `vivaldi://extensions`, enabling **Developer mode**, and choosing **Load unpacked**. Select the [extension](extension) directory. The extension runs without npm, a server, or an OmniList account. Open it from the toolbar and choose **Open side panel**. **Open library tab** is also available.

## Import one collection and read from it

1. Open **Archives** and run **Read-only stack diagnostic**. Compare the visible group names, membership counts and discarded-tab counts with Vivaldi's **Windows and Tabs** panel. Compare counts for known inactive workspaces too. The standard API does not name workspaces.
2. For private reading hosts, open **Settings → Private reading sources** and save a source rule. Grant the requested host access only where you want progress tracking. MangaBuddy, Mangak and Asura have built-in URL recognition. Enter a supported host with an empty pattern to enable its reader. Other hosts use a user-supplied pattern such as `^/read/([^/]+)/([^/]+)$`, which captures the series slug and exact chapter identifier.
3. Choose **Capture open tabs**. Keep the downloaded versioned JSON in a location independent of the browser profile. Select that file with **Verify or import session JSON**. A second selection with the same archive ID must match the SHA-256 digest of the local capture.
4. Inspect the import review. Expand **captured references** to see original titles and URLs. Recognized new titles and exact links have proposed decisions. Review aliases, ambiguous or unclassified URLs by choosing a target title, accepting a provisional title, or leaving the row pending. Choose **Ingest selected decisions** to write the accepted rows. Imported stack names and colors become manual collections. A tab's presence supplies a resume candidate.
5. Open **Library**, expand the collection and select a series to resume. **Settings** controls one-click or double-click resume and exact-URL tab reuse. Use arrow keys to navigate, Enter to open a title, and F2 for title or collection details. Use the browser's side-panel divider to resize. Filters and sorting are under **Filter**. The chapter column shows the current chapter when available, then the completed chapter or imported candidate.
6. Read a chapter in the foreground. The reader records its current chapter and URL. Scrolling through to a configured end marker, or near the bottom of a long page when no marker is configured, supplies completion evidence. Short pages and non-scroll readers can use the editor in title details. Enable reading-position capture per source if useful. A title's completed checkpoint does not move backward automatically. Incomparable identifiers remain visible in its completion history for correction.

If Vivaldi omits stack metadata, import a bookmark folder or paste a named URL list. For an existing Vivaldi saved session, open it through Vivaldi's **Sessions Panel**, then capture the reopened tabs using the standard APIs. Bookmark folders and named lists can preserve collection names independently of tab-group support. [Vivaldi saved sessions](https://help.vivaldi.com/desktop/tabs/session-management/)

## Backups and recovery

- Session JSON preserves every captured instance, including exact duplicate URLs, original tab titles, window and group IDs, stack metadata exposed by the browser, tab order and available pin and discard flags. Private windows are excluded. The session JSON remains the source of truth for the capture, including browser-internal URLs.
- **Settings → Export library JSON** backs up titles, references, review decisions, collections, progress, source rules, sync queue and receipts. Reimport on a fresh installation or into an existing library. Existing records win on an ID conflict and the import reports the count. Backups can contain private URLs, so store them locally. Account credentials stay in the browser session and are excluded from backups.
- **Restore in new windows** opens archived HTTP(S) URLs after confirmation and attempts to restore window, pin and group organization. It can contact the original sites and generates a receipt. Browser session history, page data and native workspace membership are outside the standard extension snapshot.
- For recovery without an extension installation, convert the session JSON to browser-importable bookmarks with `node tools/recover-bookmarks.mjs session.omnilist.json recovered-bookmarks.html`. The converter preserves duplicate web rows and stack names in the HTML. The full JSON also retains browser-internal tabs.

## F95 game review

From the backlog window, choose **Game inbox → Preview current window**. You can also open a saved session JSON and preview one window or stack. The preview counts F95 and itch.io observations and omissions. For the durable inbox, capture tabs from **Archives**, verify the archive, then choose **Add game discoveries to inbox**. Latest Games and F95 listings stay open during cleanup. [Scoped preview and export compatibility](docs/backlog-preview.md) · [Review states and evidence format](docs/f95-milestone.md)

## Close an imported stack

Open **Cleanup preview** on a verified browser capture after you ingest the collection. Select the collection, window or titles and choose **List eligible tabs**. Review the exact titles and URLs before choosing **Close listed tabs** and confirming. OmniList rechecks the live IDs, URLs and window and stack membership. It skips active, pinned, changed and unaccepted tabs. The closure receipt lists the results. Use the archive's restore action to recover a closed tab or collection.

Cleanup uses browser-session tab IDs. After restarting the browser, make and verify a fresh capture before using those IDs to close tabs. The earlier archive remains available for restore.

## Account sync and monitoring

Choose **Sign in to OmniList** at the top of the library or side panel and approve the connection on the OmniList website. In title details, match a catalog identity, link existing website tracking, or queue a private provisional title. Local writes work offline. **Sync pending progress** pushes up to ten due operations and pulls incremental website changes. A conflict keeps the local library readable and allows selecting website values or retrying local changes at the current revision. Save a collection and use F2 on its row to queue website sync once its members have website identities. [Website sign-in and account comparison](docs/website-signin.md)

Source identities, chapter strings, and progress can sync. Raw sessions, private source rules and browsing URLs stay local by default. To send a resume link, opt in in title details, save the selection, and explicitly queue the saved progress. Private provisional identities are account-scoped. Game discoveries export as a separate JSON interchange with provider IDs and without raw forum URLs. [Game interchange contract](docs/game-discovery-v1.md)

Monitoring starts disabled. A title can be marked priority, awaiting a season return, or manual. Mark a hiatus date and choose a review interval to populate **Hiatus review due**. For a series-specific RSS or Atom feed, save its authorized URL and choose **Check release feed**. The first item establishes the baseline. Checks are cancellable and cached. There is no scheduled bulk polling.

[Browser and API validation](docs/validation.md) · [Vivaldi extension installation](https://help.vivaldi.com/desktop/appearance-customization/extensions/)
