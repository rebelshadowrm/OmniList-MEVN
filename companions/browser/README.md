# OmniList Browser Companion

A Chromium Manifest V3 extension for capturing reading progress and syncing it with OmniList.

This source checkpoint is version **1.0.5**, exported from Browser Companion revision `b60a9806874808a8b899b3d44317f1ef8e339c33`.

## Load unpacked

Open your Chromium browser’s extension manager, turn on Developer mode, and select **Load unpacked**. Choose the `extension/` folder. Use a disposable browser profile and stay signed out for offline checks.

## Run the tests

From this folder, use Node.js 22 or later.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
```

Add `--offline` to `npm ci` when the lockfile dependencies are already cached. The tests use synthetic inputs and mocked responses. They cover reading lookup, private aliases, and staged reading sync retry.
