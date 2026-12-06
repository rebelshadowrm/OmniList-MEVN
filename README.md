OmniList-MEVN
--------------------------------  
Final Solo Project utilizing Mongoose (MongoDB), Express.js, Vue 3(installed with Vite), and Node.js  
This project is a progressive enhancement of my solo projects in the past, and is my most ambitious project to date.

Goals
-------------------------------  
The main goal of the project is allow the user varying customization options within their account. Most notable is the custom theme picker.
The rest of the site will act as a fully functional anime list website, complete with discussions and reviews.  


## Companion ingestion API review

Run `npm ci --ignore-scripts` from the repository root. The focused tests below use synthetic inputs and disposable databases. For an offline run, set `MONGOMS_SYSTEM_BINARY` to a local MongoDB executable and `MONGOMS_RUNTIME_DOWNLOAD=false`. Do not point tests at a personal or production database.

```sh
node --test server/tests/companion.test.js server/tests/companionLink.test.js server/tests/readingBatch.test.js server/tests/readingProviderConnectors.test.js server/tests/adaptiveReadingLookup.test.js server/tests/adaptiveReadingEditionGate.test.js server/tests/readingCatalogPilot.test.js
```

The API mounts in `server/index.js`. Shared account linking, imports and sync are in `server/routes/api/companion*.js`; staged reading intake and processing are in `server/routes/api/readingBatches.js` and `server/services/readingBatch*.js`. This branch is an audit snapshot, not a deployment or a claim of live ingestion acceptance.
