# OmniList Browser Companion 1.0.2 for Vivaldi

This ZIP uses `https://omnilist-mevn.herokuapp.com`. Wait until the Website Companion endpoints are ready before starting sign-in.

## Keep your current extension card and data

1. In the current extension, use **Settings → Export library JSON**. In **Archives**, save any standalone session JSON you need for tab recovery. Check that those downloads are outside the unpacked extension folder.
2. In `vivaldi://extensions`, check OmniList's loaded-from path and record its extension ID. For this installation the expected path is `C:\OmniList-Browser Companion\extension`. Extract the new ZIP elsewhere. Keep a copy of the original extension source files outside the unpacked path for rollback.
3. Use a maintenance window after the backup. If you expect Vivaldi to reopen your windows, first confirm its startup setting restores the last session. With Vivaldi fully closed, copy the contents of the extracted `extension` folder over the files at the **same loaded-from path**. Relaunch Vivaldi. On the **existing** OmniList card, use **Reload** if it still shows the old version. Keep that card installed and keep its path. Confirm the same extension ID and version **1.0.2** before using it.
4. Open OmniList **Options** or **Open library tab**, select **Sign in to OmniList**, and approve through the Website. Check **Library → Account library** for Website entries and **Settings → Open session archives** for your saved captures.

If the update fails, restore the original source files at the same unpacked path and reload that same card. A source rollback from 1.0.2 to 0.1.0 also removes the 1.0.2-only source files under `extension`. Preserve the user data and the installed card throughout. Browser tab cleanup is disabled.
