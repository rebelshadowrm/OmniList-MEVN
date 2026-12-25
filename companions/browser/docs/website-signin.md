# OmniList Browser Companion 1.0.1

The release uses `https://omnilist-mevn.herokuapp.com` and the shared `companion-v1` API. The manifest grants that one required Website host. Reader and feed access still uses optional host permissions initiated by the relevant Settings action. The local consent fixture substitutes its exact loopback origin in a test copy. It can remove the pregrant to exercise the optional permission request.

## Sign in and save

1. Open the extension's **Options** or library tab and select **Sign in to OmniList** at the top. Open the Website link, sign in there, enter the code shown in the panel, and approve. The extension confirms the account and immediately pulls its library.
2. Open **Account library** to search account titles and see Website status, rating, and progress. **Refresh from website** pulls incremental changes. Browser reading captures and private session archives remain available through **Library** and **Archives**.
3. In **Game inbox**, preview a scoped window, stack, or archive. The signed-out preview counts repeated provider identities and identical URLs, and preserves the tab occurrences in the archive. **Compare with account** sends up to 25 stable provider IDs per click. **In account** means already tracked. **New to library** requires an exact canonical match and a complete account read. **Unknown / needs review** stays unavailable for saving.
4. Select exact new rows and choose **Save selected to account**. The Website keeps existing entries and their fields. The panel rechecks the result against the Website library. Each replay skips already-tracked identities. Browser tab closing is disabled in this release.
5. Choose **Disconnect** in Settings to revoke the scoped session. Sign in again on the Website to switch accounts. The account cache, imported game evidence, and pending writes are scoped to Website origin and account ID.

**Installed in account** and **Last played** display version evidence recorded in the account. They describe the account record, which may come from a different PC. The Website release candidate does not send current publisher versions through Catalog Resolve. An **Update candidate** requires explicit cached catalog release evidence and a newer comparable version on the same channel. When the account identifies a specific catalog source record, the cached release must identify that same record.

Credentials use a dedicated extension-origin IndexedDB outside library backups. Reading content scripts run against the web page's storage origin. Credentials are revocable by the Website, with a 15-minute access token and a rotating refresh token bounded by the Website's 30-day device session. A browser restart resumes the scoped session where storage is available. If the session expires or is revoked, use **Sign in to OmniList** again.

## Same-path unpacked update

Wait for the Website companion release to be ready. Tell the operator which build to load and keep the previous files until the check is complete.

1. In the running extension, use **Settings → Export library JSON** and save any standalone session archives needed for recovery. Verify that each download exists outside the installed extension folder.
2. Extract the release archive into a separate folder. Verify the ZIP SHA-256. Save a separate copy of the current unpacked extension source so it can be restored if needed.
3. Copy the contents of the release's `extension` folder into the **existing unpacked extension path**. Open `vivaldi://extensions` and use that extension card's **Reload**. Keep the path and the installed card. Check the same extension ID, version **1.0.1**, and the saved reading and archive counts. Recheck the reading settings and start Website linking.
4. If the check fails, restore the previous file set to that same path and reload. The disposable acceptance test verifies rollback of the source files with the saved archive and reading database still present. Any device session created later can be revoked from the Website's `/link` page.

## Acceptance and rollout gate

- `npm run test:vivaldi-signin` uses the actual release UI with a disposable Website account and database. Set `OMNILIST_WEBSITE_STAGE` to the earlier Website fixture directory and `OMNILIST_WEBSITE_API_ROOT` to the shared release repository. Set `OMNILIST_WEBSITE_PUBLIC` to a fresh local Website build that includes the `/link` view. Set `NODE_PATH` to the fixture dependency directory if the Website release checkout has no installed dependencies.
- `npm run test:unpacked-update` accepts `OMNILIST_BROWSER_BASELINE` pointing to the unpacked extension extracted from the staged Browser 1.0.0 commit `82bd69a`. It exercises 1.0.0 to 1.0.1 Reload and rollback with a disposable Vivaldi profile.
- Native permission smoke test in a disposable graphical profile. Use the loopback build with optional access, click **Sign in to OmniList**, deny Vivaldi's prompt, and confirm no code appears. Retry, allow, and finish Website consent. The production build has the fixed required Website host, so the optional loopback prompt is a separate path.
- Hosted canary requires production `GET /api/companion/v1/capabilities` to report `available:true` and `deviceLink:true`. The Website team owns release preparation. With separate authorization, rehearse a single exact game through Website consent, Account library, selected save, replay, and revoke. Allow about 30–60 minutes after the hosted API is enabled and a canary account is ready.
