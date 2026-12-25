// Host the actual Website device-link and companion routes on a disposable replica set.
const { once } = require("node:events");
const { createRequire } = require("node:module");
const { randomUUID } = require("node:crypto");
const { existsSync, readFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const [checkout, site, data] = process.argv.slice(2);
const load = createRequire(resolve(checkout, "package.json"));
const { MongoMemoryReplSet } = load("mongodb-memory-server-core");
const mongoose = load("mongoose");
const express = load("express");
const cookies = load("cookie-parser");
const Device = load("./server/models/companionDevice");
const Account = load("./server/models/user/user");
const Item = load("./server/models/mediaListItem");
const optional = (file) => existsSync(join(checkout, file)) ? load("./" + file) : null;
const TrackingItem = optional("server/models/companionTrackingItem.js") || Item;
const readiness = optional("server/services/companionReadiness.js");
const Entity = load("./server/models/catalogEntity");
const Source = load("./server/models/entitySource");
const TOKEN = load("./server/models/tokens");
process.env.ACCESS_TOKEN_SECRET = randomUUID();
process.env.REFRESH_TOKEN_SECRET = randomUUID();
process.env.NODE_ENV = "test";
process.env.F95_PROVIDER = "disabled";
delete process.env.OMNILIST_ENV;

async function main() {
  const replica = await MongoMemoryReplSet.create({
    replSet: { count: 1, dbName: "omnilist_desktop_link_fixture" },
  });
  let server;
  try {
    await mongoose.connect(replica.getUri());
    await Promise.all([Device, Account, TOKEN, Item, Entity, Source,
      ...Object.values(load("./server/models/companion"))].map((model) => model.init()));
    const seed = JSON.parse(readFileSync(join(checkout, "shared/companion/v1/fixtures/catalog-resolve.seed.json")));
    await Entity.insertMany(seed.games);
    await Source.insertMany(seed.sources.map(({ provider, ...source }) => ({
      ...source, source: provider, url: "https://example.test/synthetic-source",
      freshUntil: new Date(Date.now() + 86_400_000),
    })));
    const app = express();
    app.use(express.json(), cookies());
    app.use((req, res, next) => {
      res.set("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'");
      next();
    });
    let badUri = false;
    let handoffOff = false;
    let shortExpiry = false;
    let deviceStarts = 0;
    let wrongAccount = false;
    let refreshOnRestore = false;
    let tokenPolls = 0;
    let pollWait;
    let rotations = 0;
    let trackingWrites = 0;
    let syncReads = 0;
    let enrollmentRequests = 0;
    let syncDelay = 0;
    let offline = false;
    let privacyViolations = 0;
    let exactLookupContextLeaks = 0;
    let exactReferenceLookupItems = 0;
    let fixtureRelease;
    const secrets = [];
    app.get("/api/companion/v1/capabilities", (_req, res) => {
      res.json({ apiRevision: "companion-v1", available: true, deviceLink: true, linkHandoff: !handoffOff });
    });
    app.use("/api/companion", (req, res, next) => {
      if (req.path === "/link/device") deviceStarts++;
      if (req.method === "POST" && req.path === "/v1/imports") enrollmentRequests++;
      if (offline && req.path === "/link/account") return res.sendStatus(503);
      if (req.path === "/v1/sync") {
        syncReads++;
        if (offline) return res.sendStatus(503);
        if (syncDelay) {
          const wait = syncDelay;
          syncDelay = 0;
          return setTimeout(next, wait);
        }
      }
      const clientRequest = req.path === "/link/device" || req.path === "/link/token"
        || req.path === "/link/account" || req.path === "/link/revoke"
        || req.path.startsWith("/v1/") || req.path.startsWith("/catalog/");
      if (clientRequest && (req.headers.cookie || /private-sentinel|library\.sqlite3|game[\\/]saves/i.test(JSON.stringify(req.body ?? {}))))
        privacyViolations++;
      if (req.path === "/catalog/resolve" && Array.isArray(req.body?.items)) {
        const references = req.body.items.filter(row => typeof row?.providerId === "string");
        exactReferenceLookupItems += references.length;
        exactLookupContextLeaks += references.filter(row =>
          row.title != null || row.developer != null || row.providerId.includes("://")).length;
      }
      if (req.path === "/link/token" && req.body?.grant_type === "refresh_token") rotations++;
      if (req.path === "/link/token" && req.body?.grant_type?.endsWith(":device_code")) {
        tokenPolls++;
        if (pollWait === "rate") {
          pollWait = undefined;
          return res.set("Retry-After", "7").status(429).json({ error: "rate_limited" });
        }
        if (pollWait === "slow") {
          pollWait = undefined;
          return res.status(400).json({ error: "slow_down" });
        }
      }
      if (req.path === "/link/account" && refreshOnRestore) {
        refreshOnRestore = false;
        return res.sendStatus(403);
      }
      if (req.path === "/v1/imports" && req.method === "POST") trackingWrites++;
      const path = req.path;
      const send = res.json.bind(res);
      res.json = (data) => {
        if (path === "/link/device" && data.verification_uri && badUri) {
          badUri = false;
          data = { ...data, verification_uri: data.verification_uri + "?unexpected=true" };
        }
        if (path === "/link/device" && data.device_code && shortExpiry) {
          shortExpiry = false;
          data = { ...data, expires_in: 1, interval: 1 };
        }
        if (path === "/link/account" && data.id && wrongAccount) {
          data = { ...data, id: "665000000000000000000009" };
        }
        for (const secret of [data?.device_code, data?.access_token, data?.refresh_token]) {
          if (secret) secrets.push(secret);
        }
        return send(data);
      };
      next();
    });
    const guard = readiness?.requireReady || ((_req, _res, next) => next());
    app.use("/api/companion/link", guard, load("./server/routes/api/companionLink"));
    app.use("/api/companion/v1", guard, load("./server/routes/api/companion"));
    app.use("/api/companion/catalog", guard, load("./server/routes/api/catalogResolve"));
    app.get("/api/catalog/games/" + seed.games[1]._id, (_req, res, next) => {
      if (!fixtureRelease) return next();
      res.json({ id: seed.games[1]._id, mediaType: "GAME", title: { userPreferred: seed.games[1].title },
        sources: [{ source: "F95", externalId: "932402", stale: false, metadata: { currentVersion: fixtureRelease } }] });
    });
    app.use("/api/catalog", optional("server/routes/api/companionGameDetail.js") || load("./server/routes/api/games").router);
    for (const name of ["register", "login", "logout", "auth", "user", "listTransfer"]) {
      if (!existsSync(join(checkout, "server/routes/api", name + ".js"))) continue;
      app.use("/api/" + (name === "listTransfer" ? "list-transfer" : name), load("./server/routes/api/" + name));
    }
    app.post("/__fixture", async (req, res) => {
      ({ badUri = false, handoffOff = false, shortExpiry = false,
        wrongAccount = false, refreshOnRestore = false, pollWait } = req.body);
      ({ syncDelay = 0, offline = false } = req.body);
      if (["2.0", "3.0"].includes(req.body.fixtureRelease)) fixtureRelease = req.body.fixtureRelease;
      if (req.body.seedOwner) {
        const entity = seed.games[1];
        await TrackingItem.create({ user: req.body.seedOwner, catalogEntityId: entity._id,
          mediaIdentityId: entity._id, mediaType: "GAME", source: "OMNILIST",
          externalId: entity._id, title: entity.title, status: "completed",
          rating: 7, playedVersion: { value: "1.0" } });
      }
      res.sendStatus(204);
    });
    app.get("/__fixture", async (_req, res) => {
      const protectedPath = join(data, "companion-session.dpapi");
      let protectedBytes;
      try { protectedBytes = readFileSync(protectedPath); } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      let db;
      try { db = readFileSync(join(data, "library.sqlite3")); } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      res.json({
        deviceStarts, tokenPolls, rotations, trackingWrites, privacyViolations,
        exactLookupContextLeaks, exactReferenceLookupItems, syncReads, enrollmentRequests,
        active: await Device.countDocuments({ state: "active", clientId: "omnilist-desktop" }),
        revoked: await Device.countDocuments({ state: "revoked", clientId: "omnilist-desktop" }),
        protected: !!protectedBytes && secrets.some((s) => s.length > 100)
          && !secrets.some((s) => protectedBytes.includes(s)),
        noTokensInSqlite: !db || !secrets.some((s) => db.includes(s)),
      });
    });
    app.use(express.static(site));
    app.get(["/link", "/settings"], (_req, res) => res.sendFile(join(site, "index.html")));
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = process.env.OMNILIST_SITE_ORIGIN = "http://127.0.0.1:" + server.address().port;
    if (readiness) {
      process.env.OMNILIST_COMPANION_ENABLED = "1";
      await readiness.initialize(mongoose.connection);
      if (!readiness.available()) throw new Error("Companion readiness failed for disposable replica");
    }
    console.log(origin);
    process.stdin.resume();
    await once(process.stdin, "end");
  } finally {
    if (server) {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
    await mongoose.disconnect();
    await replica.stop();
  }
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
