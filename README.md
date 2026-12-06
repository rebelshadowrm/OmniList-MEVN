# OmniList

OmniList is a media library for tracking what you watch, read, and play. The Website uses Express, MongoDB, and Vue 3.

| Component | Source and installation |
| --- | --- |
| Website | [Express API](server), [Vite client](client), and [Nuxt client](nuxt-app) |
| Browser Companion | Browser extension for collecting tabs and syncing a reading library. Public source and installation instructions are pending. |
| Desktop Companion | Windows app for tracking games and local installations. [Existing Windows x64 installer, 0.4.13](https://github.com/rebelshadowrm/OmniList-MEVN/blob/a769898fa622eec7ababff3c6eeea8f844dfd688/windows/x86_64/0.4.13/OmniList-Desktop-setup.exe). The [update branch](https://github.com/rebelshadowrm/OmniList-MEVN/tree/omnilist-desktop-updates) hosts distribution files. Public Desktop source is pending. |

[GitHub Releases](https://github.com/rebelshadowrm/OmniList-MEVN/releases) is separate from the Desktop update branch and Website deployment.

## Run the Website locally

Use Node.js 24 and a local development MongoDB. Set `MONGODB_URI` to the local database, set independent `ACCESS_TOKEN_SECRET` and `REFRESH_TOKEN_SECRET` values, and set `NODE_ENV=dev` in your local environment.

```sh
npm ci
npm --prefix client ci
npm run dev:server
```

Run `npm run dev:client` in a second terminal. Run the Website checks with `npm run test:server` and `npm run test:client`.

Keep credentials, personal exports, and captured data out of commits. Use synthetic records in tests.
