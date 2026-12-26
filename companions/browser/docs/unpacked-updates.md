# Updating OmniList Browser Companion

Use the existing Vivaldi extension card and keep the current unpacked folder path. Apply these steps when a trusted update is ready.

1. In OmniList, open **Settings → Export library JSON**. Confirm the download finished and keep it outside the extension directory. Under **Archives**, use **Save JSON** for any session archive you want to retain independently. Record the currently installed ID and version from the OmniList card at `vivaldi://extensions`.
2. Copy the existing `extension` folder to a separate rollback location. Extract the update into a separate local staging folder. Check that `manifest.json` is at the root and the release version and permissions match what you expect.
3. With the OmniList panel closed, copy the staged extension contents into the directory Vivaldi already loads. Use the existing folder as the destination and keep the same extension card. Wait until the copy completes. Apply any file removals explicitly listed by the release.
4. At `vivaldi://extensions`, enable **Developer mode**, then click **Reload** on the **OmniList Library** card. Reopen OmniList and confirm that the card shows the expected version and the same ID, and that the library, Archives and Settings still open. If account sync is in use, reconnect when prompted. Use a fresh capture before any later cleanup.

For an update with the same database schema, the rollback is to copy the saved source files back into the same directory and click the same card’s **Reload** again. A future release that upgrades the database needs a release-specific recovery procedure. Retain the pre-update library export and standalone archive JSON for that case.

The scratch test clicked the per-extension **Reload** button in Vivaldi’s Extensions manager. It compared the complete durable backup before and after, then captured the synthetic tabs again. Reload preserved the extension ID and persisted data, cleared the synthetic session credential, and rotated the capture session identifier. · [Vivaldi Extensions help](https://help.vivaldi.com/desktop/appearance-customization/extensions/)

## Future browser-managed updates

Use a **Chrome Web Store packaged extension** for browser-managed automatic updates in Vivaldi. Private visibility with trusted testers is the appropriate option for limiting installation to selected accounts. Package the executable code with each release and let the browser deliver updates for the store item. Store availability, review and the final permissions are part of a later release. [Vivaldi Store extension support](https://help.vivaldi.com/desktop/appearance-customization/extensions/) · [Chrome distribution](https://developer.chrome.com/docs/extensions/how-to/distribute) · [Private visibility](https://developer.chrome.com/docs/webstore/cws-dashboard-distribution) · [Manifest V3 code packaging](https://developer.chrome.com/docs/extensions/develop/migrate/remote-hosted-code)

Plan for a one-time portable migration if the store item has a different extension ID. Keep the unpacked installation available while validating the packaged one. Export the library and relevant standalone session archives first, then import the library backup into the empty destination through **Settings → Import library backup**. Verify the titles, archives and rules before retiring the old installation. Reconnect the account and grant any desired browser permissions in the new installation. Select the independent JSON again in **Archives** to verify a restored archive. Extension IDs are distinct from portable library data. [Extension ID documentation](https://developer.chrome.com/docs/extensions/reference/manifest/key)

The migration test extracted the scratch ZIP and loaded it unpacked from a different path in a separate profile. The new ID started with an empty library, imported the exported backup, and re-exported the same durable data except for the archive’s verification marker. Re-selecting the standalone session JSON restored that verification. This exercises portable migration across IDs. Signed Store installation and automatic delivery remain unverified.

## Local release rehearsal

From the project root run `npm run test:unpacked-update`. The Windows test copies source into a temporary workspace, stages a fixture version, checks that the ZIP contains the expected source files with the manifest at its root, and compares the extracted file hashes. The test runs headless Vivaldi in two disposable profiles and verifies that the live source folder’s files retain the same hashes. It writes a sanitized receipt to `artifacts/unpacked-update-results.json`. The scratch ZIP is for rehearsal.
