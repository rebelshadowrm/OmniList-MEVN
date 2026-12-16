# OmniList Desktop

A Vue and Tauri application for managing a local game library.

The source revision is `f32190c74b71cb5f4bb6b5a92f521ea11dfb6488`. Its checked-in app version is **0.4.5**. The Desktop release record identifies this revision as the build input for Windows **0.4.13**. That release supplied its version during packaging. This checkpoint provides source for inspection and local development.

## Build and test locally

Use Node.js 22.12 or later, a current Rust toolchain, and the platform native compiler. Run these commands from this folder.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
cargo test --manifest-path src-tauri/Cargo.toml --locked --no-default-features --lib package_versions_keep_channel_and_title_numbers
cargo test --manifest-path src-tauri/Cargo.toml --locked --no-default-features --lib phase_one_database_and_snapshot_survive_upgrade
```

Use `--offline` with npm and Cargo when their dependencies are already cached. The frontend build and core Rust tests require no signing configuration. The selected tests use synthetic data.
