// Run the current Website resolver and Desktop CLI against an isolated synthetic catalog.
const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const { once } = require("node:events");
const { spawn } = require("node:child_process");
const { existsSync, readFileSync, mkdtempSync, rmSync, realpathSync } = require("node:fs");
const { randomUUID } = require("node:crypto");
const { join, resolve, dirname } = require("node:path");
const { tmpdir } = require("node:os");

const [checkout, binary] = process.argv.slice(2);
if (!checkout || !binary)
  throw new Error(
    "Usage: node tools/catalog_resolve_live_smoke.cjs MEVN_CHECKOUT OMNILIST_CLI",
  );
const load = createRequire(resolve(checkout, "package.json"));
const fixture = (name) =>
  JSON.parse(
    readFileSync(
      join(
        checkout,
        "shared",
        "companion",
        "v1",
        "fixtures",
        `catalog-resolve.${name}.json`,
      ),
      "utf8",
    ),
  );
process.env.ACCESS_TOKEN_SECRET = randomUUID();
process.env.REFRESH_TOKEN_SECRET = randomUUID();
delete process.env.OMNILIST_ENV;
const { MongoMemoryReplSet } = load("mongodb-memory-server-core");
const mongoose = load("mongoose");
const scratch = mkdtempSync(join(tmpdir(), "omnilist-catalog-resolve-"));
let replica, server;

async function main() {
  replica = await MongoMemoryReplSet.create({
    replSet: { count: 1, dbName: "omnilist_catalog_fixture" },
  });
  await mongoose.connect(replica.getUri());
  const Entity = load("./server/models/catalogEntity");
  const Source = load("./server/models/entitySource");
  const seed = fixture("seed");
  await Entity.insertMany(seed.games);
  await Source.insertMany(
    seed.sources.map(({ provider, ...source }) => ({
      ...source,
      source: provider,
      url: "https://example.test/synthetic-source",
    })),
  );
  const snapshot = () => Promise.all([
    Entity.find().sort("_id").lean(),
    Source.find().sort("_id").lean(),
  ]);
  const before = await snapshot();
  const express = load("express");
  const app = express();
  app.use("/api/companion/catalog", load("./server/routes/api/catalogResolve"));
  app.use(express.json());
  const hasGameDetail = existsSync(resolve(checkout, "server/routes/api/companionGameDetail.js"));
  if (hasGameDetail) app.use("/api/catalog", load("./server/routes/api/companionGameDetail"));
  for (const route of ["register", "login"]) {
    app.use("/api/" + route, load("./server/routes/api/" + route));
  }
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const account = {
    email: "catalog-fixture@example.test",
    password: "disposable-" + randomUUID(),
  };
  const registration = await fetch(origin + "/api/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(account),
  });
  assert.ok(registration.ok, "Disposable registration failed");
  const rows = [
    { op: "catalog_resolve", origin, ...fixture("request") },
    { op: "connect", origin, ...account },
    { op: "catalog_resolve", origin, ...fixture("request") },
    {
      op: "import_browser",
      path: resolve(
        checkout,
        "shared",
        "companion",
        "v1",
        "fixtures",
        "browser-discovery.mixed.v1.json",
      ),
      preview: false,
    },
    { op: "browser_inbox" },
  ];
  const child = spawn(
    resolve(binary),
    ["--data", join(scratch, "desktop"), "--stream"],
    { windowsHide: true, timeout: 30000 },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  child.stdin.end(rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const [status] = await once(child, "close");
  assert.equal(status, 0, stderr);
  const [unauthenticated, login, resolved, imported, inbox] = stdout
    .trim()
    .split(/\r?\n/)
    .map(JSON.parse);
  assert.match(unauthenticated.error, /Connect your OmniList account/);
  assert.ok(login.result, login.error);
  assert.ok(resolved.result, resolved.error);
  const requests = new Map(fixture("request").items.map((item) => [item.key, item]));
  const wireItems = resolved.result.items.map(({ reference, ...item }) => {
    const request = requests.get(item.key);
    const provider = request.provider?.toUpperCase();
    assert.deepEqual(reference, provider ? {
      provider: provider === "ITCHIO" ? "ITCH" : provider,
      externalId: request.providerId,
    } : undefined);
    return item;
  });
  assert.deepEqual({ ...resolved.result, items: wireItems }, fixture("response"));
  const byKey = Object.fromEntries(resolved.result.items.map((item) => [item.key, item]));
  const f95 = byKey["game:f95:932401"];
  const vndb = byKey["desktop-vndb"];
  assert.equal(f95.state, "exact");
  assert.equal(vndb.state, "exact");
  assert.equal(f95.omniListId, vndb.omniListId);
  assert.equal(byKey["plural-title"].state, "candidates");
  assert.equal(byKey["translated-alias"].state, "candidates");
  assert.equal(byKey.unlisted.state, "unmatched");
  let exactMetadata = null;
  if (hasGameDetail) {
    const reply = await fetch(`${origin}/api/catalog/games/${f95.omniListId}`);
    assert.ok(reply.ok);
    const detail = await reply.json();
    assert.equal(detail.id, f95.omniListId);
    assert.equal(detail.title.userPreferred, seed.games[0].title);
    assert.ok(detail.externalRefs.some((ref) => ref.provider === "F95" && ref.externalId === "932401"));
    assert.deepEqual(detail.sources, []);
    assert.equal(detail.coverImage.large, "");
    exactMetadata = { canonicalIdentity: true, providerIdReturned: true, localArtDownloadAttempted: false,
      artworkAdvertised: Boolean(detail.coverImage.large), publisherSourcesReturned: detail.sources.length };
  }
  assert.equal(imported.result?.added, 2, imported.error);
  assert.deepEqual(
    inbox.result?.map(({ provider, decision }) => [provider, decision]).sort(),
    [
      ["F95", "pending"],
      ["ITCHIO", "pending"],
    ],
    inbox.error,
  );
  assert.deepEqual(await snapshot(), before);
  console.log(
    JSON.stringify({
      websiteRoute: true,
      disposableAuth: true,
      resolvedItems: resolved.result.items.length,
      f95AndVndbConverged: true,
      titleAndAliasStayedInReview: true,
      unseenTitleUnmatched: true,
      mixedBrowserInbox: inbox.result.length,
      exactMetadata,
      catalogWrites: false,
    }),
  );
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (server) await new Promise((done) => server.close(done));
    await mongoose.disconnect();
    await replica?.stop();
    if (dirname(realpathSync(scratch)) === realpathSync(tmpdir()))
      rmSync(scratch, { recursive: true, force: true });
  });
