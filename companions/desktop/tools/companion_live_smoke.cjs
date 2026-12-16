// Exercise the desktop CLI against the current MEVN implementation and a disposable replica set.
const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const { once } = require("node:events");
const { spawn, execFileSync } = require("node:child_process");
const { createInterface } = require("node:readline");
const { randomUUID } = require("node:crypto");
const { mkdtempSync, readFileSync, rmSync, realpathSync } = require("node:fs");
const { join, resolve, dirname } = require("node:path");
const { tmpdir } = require("node:os");

const [checkout, binary, option] = process.argv.slice(2);
if (!checkout || !binary || (option && option !== "--shared-f95"))
  throw new Error(
    "Usage: node tools/companion_live_smoke.cjs MEVN_CHECKOUT OMNILIST_CLI [--shared-f95]",
  );
const mevn = createRequire(resolve(checkout, "package.json"));
process.env.ACCESS_TOKEN_SECRET = randomUUID();
process.env.REFRESH_TOKEN_SECRET = randomUUID();
delete process.env.OMNILIST_ENV;
const { MongoMemoryReplSet } = mevn("mongodb-memory-server-core");
const mongoose = mevn("mongoose");
const temp = mkdtempSync(join(tmpdir(), "omnilist-companion-smoke-"));
const data = join(temp, "desktop");
let replica, server, desktop;

async function main() {
  replica = await MongoMemoryReplSet.create({
    replSet: { count: 1, dbName: "omnilist_companion_desktop_smoke" },
  });
  await mongoose.connect(replica.getUri());
  let shared;
  if (option === "--shared-f95") {
    const fixture = JSON.parse(readFileSync(join(checkout, "shared", "companion", "v1", "fixtures", "catalog-resolve.seed.json"), "utf8"));
    const f95 = fixture.sources.find((source) => source.provider === "F95");
    const game = fixture.games.find((game) => game._id === f95.entityId);
    const Entity = mevn("./server/models/catalogEntity");
    const Source = mevn("./server/models/entitySource");
    await Entity.create(game);
    await Source.create({ entityId: game._id, source: "F95", externalId: f95.externalId, url: "https://example.test/shared-f95-fixture" });
    shared = { id: game._id, title: game.title, externalId: f95.externalId };
  }
  const firstTitle = shared?.title ?? "Harbor fixture";
  const express = mevn("express");
  const app = express();
  app.use("/api/companion/v1", mevn("./server/routes/api/companion"));
  app.use(express.json());
  for (const name of ["register", "login", "refresh", "logout"]) {
    app.use("/api/" + name, mevn("./server/routes/api/" + name));
  }
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  let accessToken;
  async function website(path, method = "GET", body) {
    const response = await fetch(origin + path, {
      method,
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": randomUUID(),
        ...(accessToken ? { Authorization: "Bearer " + accessToken } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.ok(
      response.ok,
      method +
        " " +
        path +
        " returned " +
        response.status +
        (response.ok ? "" : " " + (await response.text())),
    );
    return response.status === 204 ? null : response.json();
  }

  const fixtureAccount = {
    email: "desktop-smoke@example.test",
    password: "disposable-only-" + randomUUID(),
  };
  await website("/api/register", "POST", fixtureAccount);
  ({ accessToken } = await website("/api/login", "POST", fixtureAccount));
  await website("/api/companion/v1/imports", "POST", {
    existing: "conflict",
    rows: [
      {
        media: shared ? { id: shared.id } : { kind: "GAME", title: firstTitle, localKey: "harbor" },
        baseRevision: 0,
        patch: {
          rating: 8,
          status: "playing",
          lastPlayedVersion: { value: "1.2" },
          following: true,
        },
      },
      {
        media: { kind: "VN", title: "Workshop fixture", localKey: "workshop" },
        baseRevision: 0,
        patch: { rating: 7, status: "planning" },
      },
    ],
  });
  const initial = await website("/api/companion/v1/sync?after=0");
  const seed = initial.changes.find(
    (row) =>
      row.type === "tracking" && row.value.media.title === firstTitle,
  );
  const hasSharedF95 = (item) => item.id === shared.id && item.externalRefs.some(
    (ref) => ref.provider === "F95" && ref.domain === "GAME" && ref.externalId === shared.externalId,
  );
  if (shared) assert.ok(hasSharedF95(seed.value.media));
  await website("/api/companion/v1/mutations", "POST", {
    type: "collection",
    baseRevision: 0,
    patch: { name: "Completed editions", mediaIds: [seed.value.media.id] },
  });

  desktop = spawn(resolve(binary), ["--stream", "--data", data], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: desktop.stdout })[
    Symbol.asyncIterator
  ]();
  async function call(op, fields = {}) {
    desktop.stdin.write(JSON.stringify({ op, ...fields }) + "\n");
    const line = await lines.next();
    if (line.done) throw new Error("Desktop CLI stopped before " + op);
    const response = JSON.parse(line.value);
    assert.ok(!response.error, op + ": " + response.error);
    return response.result;
  }
  await call("connect", { origin, ...fixtureAccount });
  const preview = await call("companion_preview", { reset: false });
  assert.equal(preview.rows.length, 2);
  const pulled = await call("companion_apply", {
    plan: preview.id,
    entities: preview.rows.map((row) => row.entity),
    direction: "pull",
    publish_collections: false,
  });
  assert.ok(
    pulled.rows.every((row) => row.applied),
    JSON.stringify(pulled),
  );
  const { media } = await call("library");
  const harbor = media.find((row) => row.title === firstTitle);
  assert.deepEqual(harbor.syncedCollections, ["Completed editions"]);
  assert.equal(harbor.rating, 8);
  assert.equal(harbor.playedVersion, "1.2");
  assert.equal(harbor.installState, "uninstalled");
  assert.equal(harbor.followed, true);
  const incremental = await call("companion_preview", { reset: false });
  assert.equal(incremental.unchanged, 2);
  assert.equal(incremental.rows.length, 0);

  await call("organize", {
    media: harbor.id,
    aliases: [],
    tags: [],
    collection: "Desktop favorites",
    category: "Fixture",
    rating: 9,
  });
  const changed = await call("companion_preview", { reset: false });
  assert.equal(changed.rows.length, 1);
  const pushed = await call("companion_apply", {
    plan: changed.id,
    entities: [changed.rows[0].entity],
    direction: "publish",
    publish_collections: true,
  });
  assert.ok(
    pushed.rows.every((row) => row.applied),
    JSON.stringify(pushed),
  );
  const roundtrip = await website(
    "/api/companion/v1/sync?after=" + incremental.cursor,
  );
  assert.ok(
    roundtrip.changes.some(
      (row) => row.type === "tracking" && row.value.rating === 9 && (!shared || hasSharedF95(row.value.media)),
    ),
  );
  assert.ok(
    roundtrip.changes.some(
      (row) =>
        row.type === "collection" && row.value.name === "Desktop favorites",
    ),
  );
  await call("disconnect");
  const exited = once(desktop, "exit");
  desktop.stdin.end();
  await exited;
  await new Promise((done) => server.close(done));
  server = null;
  const offline = JSON.parse(
    execFileSync(resolve(binary), ["--data", data], {
      input: '{"op":"library"}',
      encoding: "utf8",
    }),
  );
  assert.ok(
    offline.media.some(
      (row) => row.id === harbor.id && row.followed && row.rating === 9,
    ),
  );
  if (shared) {
    console.log(JSON.stringify({scope: "synthetic loopback account", sharedF95FixtureRecords: 1,
      canonicalIdPreserved: true, providerIdPreserved: true, desktopAccountRowsPulled: 2,
      sharedF95AccountReadback: 1, offlineReopenVerified: true, realCohortWrites: 0}));
  } else {
    console.log("Current MEVN Companion backend verified: two-game pull, revisions and cursor, follow, collection import and export, rating publish and offline reopening.");
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (desktop?.exitCode === null) desktop.kill();
    if (server) await new Promise((done) => server.close(done));
    await mongoose.disconnect();
    await replica?.stop();
    if (dirname(realpathSync(temp)) === realpathSync(tmpdir()))
      rmSync(temp, { recursive: true, force: true });
  });
