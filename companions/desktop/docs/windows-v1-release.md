# OmniList Desktop 0.4.13 for Windows

The current-user NSIS package retains app identifier `app.omnilist.desktop` and keeps the existing Windows data directory. It uses the production OmniList website and its Companion v1 API at `https://omnilist-mevn.herokuapp.com`. [Download OmniList Desktop 0.4.13 for Windows x64](https://raw.githubusercontent.com/rebelshadowrm/OmniList-MEVN/1bcacb298dbac543e5137fe15fc82d11d949fd50/windows/x86_64/0.4.13/OmniList-Desktop-setup.exe)

The installer SHA-256 is `2fd83b49b241a9856021b339e02848f49a4d952dbc291654991e55b9fca0f48f`. The previous public installer SHA-256 is `758b3c8ce17d8f1ea2b1447976a9d696e1990bb24bbcc6b3be792d7bf32e49fa`. [Previous 0.4.11 installer](https://raw.githubusercontent.com/rebelshadowrm/OmniList-MEVN/182e13b2f85961d21865e77d8c0515bb161603ff/windows/x86_64/0.4.11/OmniList-Desktop-setup.exe)

## Build

Build the release from Desktop commit `f32190c` on Windows with the Tauri prerequisites and project dependencies installed.

```powershell
npm.cmd ci
cargo build --locked --manifest-path src-tauri/Cargo.toml --no-default-features --bin omnilist
& ./tools/build_windows_release.ps1 -Version 0.4.13 -OutputDirectory artifacts/targeted-version-evidence/windows-0.4.13
Get-FileHash -Algorithm SHA256 'artifacts/targeted-version-evidence/windows-0.4.13/OmniList Desktop_0.4.13_x64-setup.exe'
```

The normal installer targets the production OmniList website and includes a signed updater on its own live channel. The installer has a Tauri updater signature. Windows Authenticode signing is separate. There is no origin field in the release UI. [Official Desktop update feed](https://raw.githubusercontent.com/rebelshadowrm/OmniList-MEVN/omnilist-desktop-updates/windows/x86_64/latest.json)

## Install and upgrade

For a fresh install, run the setup program as your Windows user. If your installed version has no updater, close Desktop, make a closed copy of its data directories, and run the 0.4.13 setup program under the same Windows user. If the updater is already available, use **Settings → Desktop app updates** after sign-in. Select **Check for updates**, **Download update**, then **Restart and install**. The **Help → Desktop updates** menu is available before sign-in. [Windows app update and recovery](windows-app-update-recovery.md)

Choose **Sign in to OmniList** to open the website in your default browser. Sign in to the website if needed, select **Review connection**, check the account and permissions, then select **Allow connection**. The website clears the temporary handoff from the address, and the native app keeps the device secret private and verifies the account before saving its session. Desktop finishes automatically. An already linked Desktop session continues to use its protected credentials.

Use **Set up storage** on the Library page to choose and scan a folder. **Adopt existing folders** appears only if this Windows installation has an earlier library eligible for the linked account. Adoption copies its complete root set and local records into the account profile, leaving the original SQLite file intact. From **Settings → Library directories**, use **Scan all** when ready. Previously assigned folder ownership and successful adoption persist across application restarts and account switches.

Storage setup is local by default. The options for adding games to your account explicitly authorize enrollment for the selected roots, with a separate choice for unmatched private titles. Existing authorized roots keep their settings. Canonical imports preserve existing tracking. Paths, saves, launchers, installed version and detected play stay on the device. Explicit rating and progress edits use revision checks. When the website is unreachable, a previously verified Windows session can open its own cached library, even after app restart.

## Validation and release gates

`tools/desktop_v1_smoke.py --isolated-desktop` exercises a visible test build on a separate Win32 desktop against a disposable Website instance. The test supplies a synthetic result for the folder picker and drives the remaining workflow through the packaged UI and native IPC. The migration check uses a read-only SQLite backup and compares all nine roots and 729 installation records without scanning the real folders.

A fresh Windows VM installed 0.4.3, upgraded in place to the exact public 0.4.7 installer, then used **Help → Desktop updates** to download and explicitly install signed 0.4.8 from the live feed. The restarted app verified startup and retained SQLite, the theme, and a synthetic save. A direct downgrade was blocked. With the candidate executable unavailable, the stock uninstaller and the known-good 0.4.7 installer recovered the same state. [Isolated Windows verification](https://github.com/rebelshadowrm/OmniList-MEVN/actions/runs/46338820987)

The 0.4.10 LocalGen release passed install-over from public 0.4.8. A separate VM used the regular 0.4.8 Help menu to download and apply signed 0.4.10 from the live feed, verified startup and local state, and recovered through the last-good installer with the new executable unavailable. The exact Website v113 build kept stale and changed Desktop references review-only. The positive Desktop-to-Website test applied one canonical game at 8/10 and preserved the rating on duplicate replay. [Install-over verification](https://github.com/rebelshadowrm/OmniList-MEVN/actions/runs/46362435489) · [Live updater replay](https://github.com/rebelshadowrm/OmniList-MEVN/actions/runs/46362757241)

The published 0.4.11 installer was verified in a disposable Windows VM. It installed over public 0.4.8 and preserved the linked session, SQLite, and theme. Existing and fresh Website sessions both completed through the Windows default browser without typing a code. The live v113 flow uses **Review connection** and **Allow connection**. The one-click consent UI remains a separate staged Website change. [Stock Windows sign-in verification](https://github.com/rebelshadowrm/OmniList-MEVN/actions/runs/46366453980)

Fresh Windows VMs upgraded public 0.4.8 and 0.4.10 to signed 0.4.11 from the stable feed through **Settings → Desktop app updates**. Both verified the installer before restart, then confirmed automatic startup and the same current-user install path, linked account, library records, theme and synthetic save. Afterward the app reported no newer release, and signing back in from a fresh browser profile required no code entry. The unavailable-executable recovery and downgrade tests also passed. [Live Settings verification](https://github.com/rebelshadowrm/OmniList-MEVN/actions/runs/46371349993) · [Stock installer recovery](https://github.com/rebelshadowrm/OmniList-MEVN/actions/runs/46371349969)

The unpublished installed-version candidate **0.4.12**, SHA-256 `887228d6e44a9200c87a1da3128d07459f30dc568dd6411941fd514017a47044`, was verified before the 0.4.11 promotion. A disposable Windows VM upgraded public 0.4.8 in place, scanned synthetic games through **Library → Set up storage**, and opened their **Installations** details. The view showed the packaged Ren’Py version, missing and conflicting evidence, and separate Unity/Godot engine metadata. [Installed Windows verification](https://github.com/rebelshadowrm/OmniList-MEVN/actions/runs/46368942614)

The released **0.4.13** package verified package annotations and chapter hints, the treatment of a starter-template version, wrapper-name search and punctuation-preserving title sort. It includes the 0.4.11 browser sign-in path, save evidence and LocalGen matching review. Before promotion, the exact public 0.4.11 installer upgraded to the exact signed 0.4.13 package through Settings in a disposable Windows VM. A local HTTPS fixture in that VM supplied only the updater response. The live website still handled sign-in. Installations kept their IDs, launchers, explicit grouping and manual version after rescan, and the existing backup passed verification. [Targeted Windows verification](https://github.com/rebelshadowrm/OmniList-MEVN/actions/runs/46370705203) · [Prepromotion upgrade](https://github.com/rebelshadowrm/OmniList-MEVN/actions/runs/46373150919)

After promotion, a fresh Windows VM repeated the 0.4.11 → 0.4.13 Settings upgrade using the public stable feed. It confirmed signed download, automatic restart, preserved login and SQLite records, unchanged synthetic save bytes, and a successful backup verification after rescan. A fresh website session also signed in without code entry. The stock recovery rehearsal confirmed that the 0.4.11 installer can independently restore the executable while preserving local state. [Public Settings upgrade](https://github.com/rebelshadowrm/OmniList-MEVN/actions/runs/46373436579) · [Stock installer recovery](https://github.com/rebelshadowrm/OmniList-MEVN/actions/runs/46373436526)

Run the stock installer and recovery checks in a disposable Windows account or VM. Production sign-in and account-pull canaries use a separate authorized test account. The Windows package and the hosted Companion API can be released independently.
