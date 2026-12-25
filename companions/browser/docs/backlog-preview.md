# Scoped game backlog preview

From the game backlog window, choose **Game inbox → Preview current window**. For a stack, choose it under **Stack** and select **Preview selected scope**. The extension reads tab and stack metadata in that window. It does not open, activate, reload, or close the pages.

For an existing OmniList version 1 session JSON, choose **Open a previously saved session JSON**, then select the window and optional stack. The window chooser uses IDs and counts. Only the selected scope is classified. A proprietary Vivaldi session file is outside the supported import format. If the source is available only in the running browser, the direct handoff is **Game inbox → Preview current window** from the backlog window.

The preview is read-only. **Save scoped session JSON** writes a local copy with every selected occurrence, including duplicates and omitted rows. The scoped copy cannot authorize cleanup against the original session. The preview does not populate the inbox or change follow state. The reading review and progress pipeline use their existing entry points.

## Identity and counts

- F95 uses the numeric thread ID across thread slugs, pages, supported hosts and query variants. F95 listings and other non-thread URLs are omitted.
- itch.io uses the exact lowercase `creator/project` ID derived from a project root on `creator.itch.io`. Creator profiles, browse/search pages, and nested paths such as devlogs or downloads are omitted.
- Keep-open rules also exclude Latest Games and other protected pages or stacks. The breakdown reports pending navigation, unavailable URLs, unverified tab or stack metadata and other sites. The raw selected observations stay available locally.
- Duplicate count is recognized occurrences minus unique provider identities. Catalog matches are suggestions or identities, separate from installed or release status. No source title or URL proves an installation, new release or update. The status remains **Unknown** until the applicable Desktop/catalog evidence exists.

## Catalog Resolve contract

The adapter targets `POST /api/companion/catalog/resolve`. It uses an explicit loopback origin and accepts a single canonical provider identity per call. Website requires a bearer token from the existing OmniList login. The caller supplies a synthetic or otherwise separately approved identity. The preview has no network call and never supplies archive rows to this adapter. **Load cached Catalog Resolve response** attaches a local response by exact key, including Browser rows in the shared multi-client fixture.

```json
{"items":[{"key":"game:itch:creator/project","provider":"ITCHIO","providerId":"creator/project"}]}
```

For F95, use `game:f95:1234`, provider `F95`, and provider ID `1234`. The Website contract permits optional `title` and `developer`. The Browser adapter sends only the key and provider identity. Responses carry `key`, `state` (`exact`, `candidates`, or `unmatched`), and optionally `omniListId` and `candidates`. Browser requires an OmniList ID for an exact result and displays candidate IDs with supplied titles/developers. It never merges discoveries from a candidate response or treats a catalog match as installation evidence. The actual authenticated Website route passed on a disposable local database seeded with the shared fixture. [Catalog Resolve receipt](../artifacts/catalog-resolve-local-results.json)

## Discovery v1 consumer handoff

**Export F95-only v1** retains the legacy provider contract. **Export mixed v1** uses the same top-level and per-record fields and includes all itch.io rows as `{"provider":"ITCHIO","externalId":"creator/project"}`. The F95 portion is identical to the F95-only export for that preview. Both export choices are explicit. The mixed file contains neither raw tab URLs nor the observation list. [Existing v1 contract](game-discovery-v1.md)

The earlier cross-client check accepted 300 F95 and 250 itch.io rows in the Website parser. The Desktop CLI tested at that time accepted F95-only and rejected the mixed file with **Unsupported Browser provider identity**. Current mixed Desktop compatibility is being verified separately.

## New to library dry-run

1. Open **Game inbox** and pick one archived window or stack. If the backlog exists only as open tabs, start in that window and choose **Preview current window**. Keep the original archive and save the separate scoped JSON with **Save scoped session JSON**.
2. Under **Compare with the library**, choose that saved file in **Confirm the saved scoped session JSON**. A checksum mismatch blocks confirmation. Keep the JSON as a separate local backup. Confirm the new file again if you change or rerun the scope.
3. In the correct Website account, use **Settings → Import and export lists → Export private companion data**. Load the resulting local file into **Website Companion v1 account export**. Also load a current cached Catalog Resolve response for the stable IDs through the existing Game inbox control. Exact IDs group provider variants. Conflicting IDs, candidate matches, and unmatched identities need review.
4. Load a path-free Desktop evidence file through **Import local Desktop/catalog evidence**. Include both installed and save-only coverage. A missing field or a missing known source identity counts as missing coverage. When Desktop confirms both are absent, use a row like this:

```json
{
  "format": "omnilist.game-evidence",
  "version": 1,
  "records": [
    {
      "source": {"provider": "F95", "externalId": "123"},
      "desktop": {"installed": false, "saveOnly": false}
    }
  ]
}
```

5. Select **All library comparisons** to see tracked, installed, save-only, and unresolved rows. Select **New to library** for exact catalog matches absent from the Website account snapshot and explicitly absent from both Desktop inventories. The scoped JSON confirmation enables **Export New to library v1**. The file uses the existing mixed v1 contract once per stable provider identity, including the F95 and itch.io identities of a single canonical queue row.
6. In Website **Discovery → Preview import**, choose only the discovery v1 file if you want to review the Website draft. Keep the session JSON, account export, and Desktop evidence local. The Website preview stores a discovery draft. Applying discoveries and adding a canonical game to the library are separate choices. Stop at preview for a dry-run.

The comparison uses cached evidence and keeps game tabs out of cleanup at both preview and execution. A later cleanup workflow must verify each exact source URL in a confirmed recoverable archive, recheck that the canonical game is saved or tracked in the account, and revalidate the open tab before explicit approval. A matched title, duplicate occurrence, inbox review state, or version difference gives no closure eligibility.

The synthetic Website test exercises its authenticated Discovery preview, replay, and explicit library save against a disposable account. The mixed F95 and itch.io variant pair shares one canonical entry, while a same-title F95 sequel has its own ID. The account export confirmed the explicitly saved entry. [Website receipt](../artifacts/library-preview-website-results.json)

## Verification

All measured counts are synthetic. The headless run loaded a 1,300-tab archive window plus an out-of-scope sentinel. It exercised the Game inbox file input and current-window/stack buttons, checked both exports, and reran manga resume and automatic progress. It used an isolated profile and loopback fixtures. The cleanup test intercepted tab removal and closed zero fixture tabs. [Sanitized headless receipt](../artifacts/headless-milestone-results.json) · [Core results](../artifacts/library-preview-core-results.tap)
