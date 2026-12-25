# Browser Companion 1.0.2 local pilot

The local pilot ZIP has a fixed Website origin of `http://127.0.0.1:5187`. Use it with a compatible isolated OmniList Website and a disposable account. The production-origin source stays separate. This package is for the local pilot.

- **Library** opens local reading progress and the Website account library. **Review reading tabs** keeps one review row per source identity and shows distinct URLs, captured chapters, and recorded account progress for linked entries. Keep your saved resume point or explicitly choose a captured URL for local resume. Reviewing tabs does not publish chapter completion.
- **Game Inbox** previews open windows or a saved archive. **Compare with account** checks provider IDs against the shared Website API. It identifies previously tracked games, account-recorded installations, new exact matches, stale comparisons and unmatched titles. A failed refresh clears selection and disables saving until a comparison succeeds. Legacy offline evidence and exports have their own tools.
- **Settings** holds Website sign-in, private reading sources, session archives and library backup controls. Paste a sample chapter URL and confirm the extracted series and chapter. Browser page tracking requires a separate opt-in. The MangaBuddy to MangaKO tool only previews a possible URL for the exact HTTPS host and does not navigate or change bookmarks or tabs.

Catalog Resolve in the current Website contract has no publisher version or channel. Game Inbox shows that the version is unavailable and withholds possible updates in the account flow. Comparing progress for unlinked reading titles, confirming cross-site availability, and enabling approval-based cleanup are future work. Tab cleanup stays disabled. Archives can be verified and restored from Settings.

For a same-path update, back up the reading library and any standalone archives first. Extract the ZIP elsewhere, replace the source files in the existing unpacked path, and use that extension card's **Reload**. Keep the old source files for rollback. The staged verification exercises these steps in disposable Vivaldi.
