# F95 inbox and keep-open rules

Open **Archives** to capture all tabs, select individual tabs, or capture eligible F95 threads. The last option includes recognized thread URLs and skips protected pages and stacks. A selected or full archive can include those protected pages for backup. Captures preserve every tab occurrence with the available window, group, title and URL. Select the exported JSON to verify it before ingestion.

The archive review has separate actions for library titles and F95 discoveries. **Add F95 threads to inbox** creates one local discovery per exact F95 thread ID, including across slugs, pagination and supported F95 hosts. Duplicate occurrences remain in the archive and references. **Pending**, **Seen**, **Followed** and **Dismissed** are reversible local choices. Import does not follow games or queue website changes. Pending discoveries are ineligible for closure. The original game-discovery v1 export still contains the same fields and is independent of inbox state. [Game discovery v1](game-discovery-v1.md)

The reading library continues to show manga and other reading titles. Mixed archives retain the original group or bookmark folder on both kinds of entry. Existing game entries appear in the inbox, and existing explicit follows are recognized until you choose another inbox state.

## Cleanup

**Settings → Keep open during cleanup** accepts additional page/stack names and full HTTP(S) URLs. Names match after case, spacing and punctuation normalization. A URL rule matches its exact origin and path or a child path. A query in the rule also has to match. The built-in rule always protects names containing the phrase **Latest Games** and unclassified F95 pages, including listings. Unavailable stack information or invalid policy keeps affected tabs open.

The same rules apply to the archived and current tab throughout preview and execution. Creating a preview leaves all tabs open. A confirmed preview only authorizes its listed tab IDs. Execution rechecks URL, pin and active state, window and stack membership, review status, and protection. A rename or newly saved rule can disqualify an approved tab. The browser’s tab removal API takes IDs and has no atomic compare-and-close operation.

## Account-backed actions

**Scan & Sync this window** can enroll eligible F95 threads as planned games. A compatible Website can save an unresolved F95 identity on a page flagged **Details under review**. Game enrollment keeps existing account history. Installed and update labels still depend on explicit evidence.

A verified archive offers separate actions for duplicate tabs, games with saved progress, and saved new interests. Duplicate cleanup requires an unchanged matching tab to remain open. The other two actions check the Website's account evidence, then revalidate the exact open tabs before confirmation. Game listings and protected tabs stay open.

Run `npm run test:duplicate-cleanup` for the explicit preview, stale-tab check, confirmed removal and restore flow in a disposable profile.

## Optional status evidence

The inbox starts at **Unknown**. Import a local evidence snapshot under **F95 inbox**. Import replaces the previous snapshot. Fields have to refer to the exact F95 thread ID. OmniList stores the recognized observations locally and does not use file paths, browsing history or URLs from this format.

```json
{
  "format": "omnilist.game-evidence",
  "version": 1,
  "records": [
    {
      "source": {"provider": "F95", "externalId": "5411"},
      "desktop": {"installed": true, "version": "2.0", "channel": "stable"},
      "catalog": {"latestVersion": "2.1", "channel": "stable"}
    }
  ]
}
```

Either observation may be absent. Desktop's `installed` is required when a Desktop observation exists. `version`, `latestVersion`, and `channel` are optional literal strings. Catalog may supply the optional boolean `newRelease`.

| Badge | Required evidence |
| --- | --- |
| Installed | Desktop reports the exact game installed. |
| Update | Desktop reports it installed, both channels match explicitly, and the catalog dotted numeric version is higher. The extension preserves both literal version strings. |
| New | Desktop reports the game absent and Catalog explicitly marks it as a new release. |
| Unknown | There is insufficient evidence for the other badges. |

The browser does not contact Desktop or a catalog to generate this snapshot. An automatic producer or connector is remaining work for whoever owns those data sources. This sidecar leaves the discovery export contract intact.

## Verification

Run `npm test` and `npm run test:vivaldi`. The latter starts a headless Vivaldi instance with a fresh synthetic profile and a loopback-only fixture proxy. Content scripts, archive upload, library review, inbox, settings, preview and reading resume run through the extension. The fixture intercepts the download and tab-removal transports. It records what would reach the removal call and leaves all synthetic tabs open until browser teardown. There is no personal profile access, foreground window, mouse input, production login or remote download.
