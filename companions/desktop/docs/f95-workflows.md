# F95 discovery and release workflows

## What informed the implementation

The installed Windows F95zone Library executable identified itself as 1.11.20. The older downloaded installer was 1.7.0. The installed directory contained the executable and uninstaller. No standalone source checkout was available. The findings below come from the installed package’s module names, embedded interface text, field names and Windows protocol registration. They establish which operations the app describes. They do not establish its complete ranking logic or permission to use its service.

| Observed in Library | Desktop behavior |
| --- | --- |
| Name lookup, first words, separate lookup by thread ID | Use the existing isolated F95 website connector for title and creator searches. Check a shortened query on eligible misses. Open or confirm one known thread separately. |
| Installed version, played version, skipped version and a reminder time | Keep the existing per-copy evidence and verified release comparison. Skip or snooze that published version locally. |
| Similar games and related works | Show up to eight games already in the current library with matching creator credits, a shared collection or at least two shared tags. Show the reasons. |
| Watched and ignored lists, change feed, app link handler | Retain OmniList’s own account enrollment, owner-scoped sync, publisher checks and Browser import. No Library account access or watch-list changes. |
| Separate copies, folder operations, save backup and editing | Retain Desktop’s scan, save ownership, recovery and replacement safeguards. No injection into games, save editing or automatic file operations. |

Windows uses the `f95zone-library` URI scheme to open F95zone Library. A grant listed under that app in Connected Apps belongs to that app. [F95’s OpenID Connect configuration](https://f95zone.to/oidc/.well-known/openid-configuration) lists sign-in capabilities and a `library` scope. It does not specify whether an independent app can search by title. OmniList can search in the browser that you approve or in its own F95 window. It leaves F95zone Library’s files and credentials alone.

## How to use it

Sign in to OmniList. Desktop checks My List, known IDs and the public catalog first. A unique, verified match on the title and developer declared by the package can reuse a page without contacting F95. A title alone is insufficient. Games that still need details can keep a public page flagged for enhancement while identification continues. Installation paths and saves stay private.

Choose **Sign in to F95** during setup or under **Settings → Account & app → F95 connection**. Choose **Check F95 sign-in** if Desktop already knows your member number.

- **Use the browser.** Sign in to the same OmniList account in the extension in your system’s default browser. When Desktop opens the connection page, choose **Use this browser** and grant access to `https://f95zone.to/*`. If prompted, use **Open F95**, sign in on F95, then return and choose **Check sign-in again**. Confirm the member in Desktop the first time.
- **Use Desktop.** Without a responding extension, Desktop checks its own F95 window automatically. You can also choose **Use Desktop instead** in the extension or **Sign in here instead** during the check in Desktop. Sign in on F95’s own page.
- **Stop browser searches.** Choose **Stop helping Desktop** in the extension’s Settings. This leaves your F95 member on OmniList. Use **Manage on OmniList** to disconnect it across devices.

**Your OmniList account** remembers the confirmed F95 member number and game links across installations. The number tells Desktop which member to expect. It cannot authorize a search by itself.

**The approved browser** runs lookups using its own F95 sign-in. The Website relays the member number, game search terms, and filtered results between the two approved devices. Search requests expire in memory. Automatic scans use a responding paired extension without opening a tab. When you use Desktop’s F95 window, it keeps a separate sign-in for your OmniList account on this PC. Passwords and session cookies stay in the browser where you signed in. A different member blocks the search. If F95 asks Desktop to wait, searches pause until the cooldown ends.

**Linking progress.** A search can find a likely thread before the Website has verified the page. Library shows the remaining searches and the matches awaiting verification separately. Desktop checks settled IDs while searching the next games, reuses recent complete searches, and observes each service’s cooldown. Pausing stops new lookups. **Resume linking** continues from the saved results. A filename, incomplete search, or competing match still needs review. Cached preview images can fill in after the link appears. An absent cover by itself does not indicate a failed link.

**Multiple installations.** Use the Library quick view to compare versions and folders on the game’s **Installations** tab. Desktop can recognize a shared catalog page, a verified external ID, or a matching declared game name and project-specific Ren’Py save namespace. A normalized name alone is insufficient. Separate installments, conflicting IDs or personal edits prevent automatic consolidation of distinct pages. Choosing a primary copy only changes the default launch target.

**Manage on OmniList** opens [F95 account management](https://omnilist-mevn.herokuapp.com/link#f95-connection) in the system’s default browser. Disconnect there to stop future F95 account searches across devices. Existing games, ratings and recorded matches remain on OmniList.

The browser extension uses the numeric thread IDs in recognized URLs. It checks the signed-in OmniList account and does not need Desktop’s F95 session. Use **F95 Tabs** for review and selected actions.

F95 URLs use the numeric thread ID. Slugs, version text, host aliases, page numbers and queries can vary. Different IDs stay distinct even with the same title. If a source is missing or contradictory, review the linked copies and all account pages before linking. An incomplete refresh suppresses stale account interests and keeps local discoveries available.

Open **Settings → Account & app → F95 connection**. **Search unresolved again** retries completed misses. A full label search and any useful creator search run first. When those return no plausible title, the worker tries at most one distinct two- or three-word prefix from an already sanitized title. The existing search pacing, cache, cancellation and page bounds apply. The full original labels, part and edition checks still control acceptance. A partial name alone is insufficient. Incomplete and capped searches remain separate from completed misses.

In Library, open **Diagnostics** to check page sources and lookup results. Right-click a game and choose **Review F95 match**. Select a candidate or choose **Link thread by URL or ID**. A pasted number is an unverified user choice. Open the canonical thread to check it before confirming. Only the numeric ID is used to open a page. Confirmation stays local to the observed installation and may supply a cover or support a separate account preview. Existing recorded links take precedence. Changing the installation identity invalidates the confirmation. Undo restores the earlier lookup with its candidates and queries.

The Library context menu and game overview expose a thread only when the current evidence gives a single ID. Similar-game suggestions use local evidence and cached catalog tags. They never merge games or affect identification.

Use **Skip** or **Remind me later** in Updates or the game overview. **Later** and the Library quick view **Skipped and snoozed releases** let you restore a release. This hides the published update indicator for the selected version only. Local copies, on-disk replacement review, played versions, follow settings and the publisher check remain independent.

## Reproduction

Run the checks below in the Desktop checkout. The optional audit uses only aggregate output and the existing frozen evidence, signed-in receipt and response cache. It estimates opportunities for a broader query without contacting F95 or re-reading installations.

```powershell
python -X utf8 -m unittest discover -s tools -p 'test_f95*.py'
python -X utf8 tools/f95_first_words_audit.py <frozen-coverage-directory>
cargo test --manifest-path src-tauri/Cargo.toml --locked --no-default-features --lib
npm run build
./tools/build_f95_worker.ps1
```

The [Windows rehearsal](desktop-reconciliation.md) uses disposable accounts, a temporary client build and simulated publisher responses. It also exercises the thread preview and undo, local recommendations, release reminders and restart. The worker build is packaged separately by the Windows release script.

## Beta catalogue and account review

Desktop keeps a private SQLite catalogue in the selected OmniList profile. Successful F95 website searches contribute public work metadata and dated title variants. Receipts are keyed by a digest of the search route and term. Positive receipts expire after seven days and empty receipts after a day. Listings and first-post release qualifiers expire after 90 days. Raw website pages, authentication data and first-post text are excluded. Changes to installed files invalidate the corresponding installation decision.

**Scan installed games** reuses completed title searches when the current local labels have one supported identity in the shared index. Shorter terms broaden retrieval only. A page limit or provider interruption during a lookup keeps the affected result unlinked. **Search unresolved again** performs fresh title searches and tries a forum title search on remaining misses. Review forum suggestions before confirming a link. A work link does not verify that two editions share an upgrade path.

When title evidence contains joined words, Desktop tries the original and spaced spellings. It can also expand initials from a matching launcher or package directory, compare a chapter build with the base work, and try alternate punctuation. The packaged Windows worker uses [Wordninja](https://github.com/keredson/wordninja) to generate extra search terms locally. Use the worker build environment for equivalent source replays. A guessed word boundary or shorter query cannot authorize a match. Complete local labels must still identify a unique compatible work. Multiple plausible IDs require distinguishing evidence or review.

Open a game?s **Overview** to see the selected copy?s file evidence and F95 lookup reason. **Add local details** saves a private creator and description in this profile. These fields stay separate from catalog metadata, matching inputs and public submissions. A later link keeps the draft. Clear both fields and save to remove it.

To check for dependence on a populated index, run `tools/f95_catalogue_audit.py` with `--cold` and a copy of the checkpoint. The index starts empty and receives only responses for queries the worker makes. Omit `--live` to keep the audit offline. Missing requests are counted separately. The audit?s historical delta uses the original file discovery report, so compare saved per-copy IDs directly for a more recent baseline.

In **Updates**, daily checks are off by default. When enabled, they run while Desktop is open for followed account games only. A newer outstanding release pauses that game until you skip the release or catch up. Snoozing changes the reminder time. **Check updates** remains available for all tracked games. Follow changes, cooldowns and unfinished batches survive a restart. After three consecutive request failures use **Resume check**. Only release metadata is requested.

For the offline comparison, run `python -X utf8 tools/desktop_f95_comparison.py $env:OMNILIST_DESKTOP_EXE` with the headless CLI. The synthetic URL cases compare native thread previews with the text extraction behavior of F95Checker. The separate package cases model the documented title and first-words lookups. They cannot measure the proprietary Library ranking or live source availability.
