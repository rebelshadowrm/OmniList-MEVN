// Disposable exercise of the reviewed title-to-identity-to-update workflow.
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {randomUUID} = require('node:crypto');
const {once} = require('node:events');
const {mkdtemp, mkdir, rm, writeFile} = require('node:fs/promises');
const {createRequire} = require('node:module');
const {tmpdir} = require('node:os');
const {join, resolve} = require('node:path');

const [checkout, binary] = process.argv.slice(2);
if (!checkout || !binary || !process.env.MONGOMS_SYSTEM_BINARY) {
    throw Error('Usage: set MONGOMS_SYSTEM_BINARY, then run node tools/catalog_creation_pilot.cjs MEVN_CHECKOUT DESKTOP_CLI');
}
process.env.MONGOMS_RUNTIME_DOWNLOAD = 'false';
process.env.ACCESS_TOKEN_SECRET = randomUUID();
process.env.REFRESH_TOKEN_SECRET = randomUUID();
delete process.env.OMNILIST_ENV;
const load = createRequire(resolve(checkout, 'package.json'));
const mongoose = load('mongoose');
const express = load('express');
const jwt = load('jsonwebtoken');
const {MongoMemoryReplSet} = load('mongodb-memory-server-core');
const Entity = load('./server/models/catalogEntity');
const Source = load('./server/models/entitySource');
const User = load('./server/models/user/user');
const Catalog = load('./server/services/companionCatalog');
const authenticate = load('./server/security/authenticateToken');
const {ApiError} = load('./server/utils/companionInput');
const {canonicalEntityRef} = load('./server/utils/entityRef');
const {discoveryText, objectId, sourceIdentity} = load('./server/utils/gameInput');

const release = {title: 'Copper Beacon', developer: 'Signal Studio', alias: 'Beacon of Copper', thread: '952401'};
const second = {title: 'Twilight Relay', developer: 'Another Studio', thread: '952402'};
const candidates = new Map([[release.thread, release], [second.thread, second]]);

function fixtureConnector() {
    return {
        titleQueries: [],
        idQueries: [],
        version: '1.2.0',
        updateAvailable: true,
        search(query) {
            this.titleQueries.push(query);
            if (query === 'Unavailable Discovery') throw new ApiError(503, 'connector_unavailable', 'Fixture discovery unavailable');
            if (query === release.title) return [release];
            if (query === 'Ambiguous Discovery') return [release, second];
            return [];
        },
        update(thread) {
            this.idQueries.push(thread);
            assert.equal(thread, release.thread);
            if (!this.updateAvailable) throw new ApiError(503, 'connector_unavailable', 'Fixture release unavailable');
            return this.version;
        },
    };
}

function pilotRoutes(app, connector) {
    // This curator adapter exists only in the loopback runner. Website auth, catalog
    // creation, unique source storage and public search remain the real implementations.
    const router = express.Router();
    const offered = new Set();
    router.get('/discovery', (req, res) => {
        const results = connector.search(discoveryText(req.query.title, 'title', 200));
        results.forEach(row => offered.add(row.thread));
        res.json({results});
    });
    router.use(authenticate, express.json(), (req, res, next) => {
        if (req.account?.role !== 'ADMIN') throw new ApiError(403, 'forbidden', 'Catalog curator required');
        next();
    });
    router.post('/review', async (req, res) => {
        const selected = candidates.get(req.body?.thread);
        if (!selected || !offered.has(selected.thread) || req.body.approved !== true) {
            throw new ApiError(400, 'review_required', 'Select and approve a fixture candidate');
        }
        const ref = canonicalEntityRef({provider: 'F95', domain: 'GAME', externalId: selected.thread});
        const provider = sourceIdentity('F95', selected.thread);
        let result;
        await mongoose.connection.transaction(async session => {
            const existing = await Catalog.exact(null, {externalRefs: [ref]}, session, true);
            if (existing.length > 1) throw new ApiError(409, 'identity_conflict', 'Conflicting shared identities');
            if (existing.length) {
                result = {id: String(existing[0]._id), created: false};
                return;
            }
            const page = await Catalog.saveIdentity(String(req.account._id), req.account.role, {
                shared: true, kind: 'VN', title: selected.title, developer: selected.developer,
                aliases: selected.alias ? [{title: selected.alias}] : [],
            }, 0, session);
            await Source.create([{...provider, entityId: page._id, linkedBy: req.account._id,
                fetchedVia: 'fixture-discovery'}], {session});
            result = {id: String(page._id), created: true};
        });
        res.status(result.created ? 201 : 200).json(result);
    });
    router.post('/refresh/:id', async (req, res) => {
        const id = objectId(req.params.id);
        const page = await Catalog.byId(null, id, null);
        const refs = page && await Catalog.serialize(page, null, {publicOnly: true});
        const f95 = refs?.externalRefs.filter(ref => ref.provider === 'F95') ?? [];
        if (f95.length !== 1) throw new ApiError(409, 'source_required', 'Exactly one F95 source is required');
        const filter = {entityId: page._id, source: 'F95', externalId: f95[0].externalId};
        const now = new Date();
        let version;
        try {
            version = connector.update(filter.externalId);
        } catch (error) {
            if (error.code !== 'connector_unavailable') throw error;
            await Source.updateOne(filter, {$set: {lastAttemptAt: now, error: {code: error.code, at: now}}});
            throw error;
        }
        const result = await Source.updateOne(filter, {
            $set: {'metadata.currentVersion': version, lastAttemptAt: now, lastSuccessAt: now, fetchedVia: 'fixture-id'},
            $unset: {error: ''},
        });
        assert.equal(result.matchedCount, 1);
        res.json({id: String(page._id), version});
    });
    app.use('/pilot', router);

    // The public title-search pilot intentionally returns no live source metadata.
    // Project the single cached fixture field into the existing Desktop detail shape.
    app.get('/api/catalog/games/:id', async (req, res, next) => {
        if (!/^[a-f0-9]{24}$/.test(req.params.id)) return next();
        const sources = await Source.find({entityId: req.params.id, source: 'F95'})
            .select('source externalId metadata.currentVersion error.code').lean();
        const send = res.json.bind(res);
        res.json = body => send(body.id ? {...body, sources: sources.flatMap(source =>
            source.metadata?.currentVersion ? [{source: source.source, externalId: source.externalId,
                metadata: {currentVersion: source.metadata.currentVersion}, stale: Boolean(source.error?.code)}] : [])} : body);
        next();
    });
}

async function desktop(home, request) {
    const child = spawn(resolve(binary), ['--data', join(home, 'desktop'), '--renpy-save-root', join(home, 'saves'), '--stream'],
        {windowsHide: true, timeout: 25000});
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', text => stdout += text);
    child.stderr.setEncoding('utf8').on('data', text => stderr += text);
    const closed = once(child, 'close');
    child.stdin.end(JSON.stringify(request) + '\n');
    const [status] = await closed;
    assert.equal(status, 0, stderr);
    return JSON.parse(stdout);
}

async function main() {
    const home = await mkdtemp(join(tmpdir(), 'omnilist-creation-pilot-'));
    let mongo, server;
    try {
        mongo = await MongoMemoryReplSet.create({instanceOpts: [{ip: '127.0.0.1'}],
            replSet: {count: 1, dbName: 'omnilist_creation_fixture'}});
        await mongoose.connect(mongo.getUri());
        await Promise.all([User.init(), Entity.init(), Source.init()]);
        const account = role => User.create({userName: role.toLowerCase(), email: role.toLowerCase() + '@example.test',
            password: 'unused-' + randomUUID(), role});
        const [admin, member] = await Promise.all([account('ADMIN'), account('USER')]);
        const token = user => jwt.sign({purpose: 'access', user: {_id: String(user._id)}, sessionVersion: 0},
            process.env.ACCESS_TOKEN_SECRET, {expiresIn: '5m'});
        const adminToken = token(admin), memberToken = token(member);
        await Entity.create([{title: 'Two Signals', titleKeys: ['two signals']}, {title: 'Two Signals', titleKeys: ['two signals']}]);
        const connector = fixtureConnector();
        const app = express();
        app.disable('x-powered-by');
        pilotRoutes(app, connector);
        app.use('/api/catalog', load('./server/routes/api/companionGameDetail'));
        app.use('/api/companion/v1', load('./server/routes/api/companion'));
        app.use((error, req, res, next) => {
            if (!error.status) console.error(error);
            res.status(error.status ?? 500).json({code: error.code ?? 'internal_error'});
        });
        server = app.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const origin = 'http://127.0.0.1:' + server.address().port;
        const request = async (path, expected, {body, auth} = {}) => {
            const response = await fetch(origin + path, {method: body === undefined ? 'GET' : 'POST',
                headers: { ...(auth && {Authorization: 'Bearer ' + auth}), 'Content-Type': 'application/json',
                    'Idempotency-Key': randomUUID() }, body: body === undefined ? undefined : JSON.stringify(body),
                signal: AbortSignal.timeout(10000)});
            const data = await response.json();
            assert.equal(response.status, expected, JSON.stringify(data));
            return data;
        };
        const operation = async (op, fields) => {
            const response = await desktop(home, {op, ...fields});
            assert.ok(!response.error, response.error);
            return response.result;
        };
        const search = query => operation('catalog_search', {origin, query});
        const discover = async (query, expected = 200) => {
            const result = await search(query);
            return result.results.length || result.more ? {source: 'OmniList', ...result}
                : {source: 'fixture', ...(await request('/pilot/discovery?title=' + encodeURIComponent(query), expected))};
        };
        assert.equal((await discover('Two Signals')).results.length, 2);
        const staleKeys = await Entity.insertMany(Array.from({length: 49}, (_, index) => ({
            title: 'Stale Index Fixture ' + index, titleKeys: ['capped search'],
        })));
        assert.deepEqual(await discover('Capped Search'), {source: 'OmniList', results: [], more: true});
        await Entity.deleteMany({_id: {$in: staleKeys.map(row => row._id)}});
        assert.deepEqual(connector.titleQueries, []);
        assert.deepEqual(await search(release.title), {results: [], more: false});
        assert.deepEqual((await discover(release.title)).results, [release]);
        assert.equal((await discover('Ambiguous Discovery')).results.length, 2);
        assert.deepEqual((await discover('Genuine Miss')).results, []);
        assert.equal((await discover('Unavailable Discovery', 503)).code, 'connector_unavailable');
        assert.equal(await Entity.countDocuments(), 2);
        assert.equal(await Source.countDocuments(), 0);
        const review = {thread: release.thread, approved: true};
        await request('/pilot/review', 401, {body: review});
        await request('/pilot/review', 403, {body: review, auth: memberToken});
        await request('/pilot/review', 400, {body: {...review, approved: false}, auth: adminToken});
        const created = await request('/pilot/review', 201, {body: review, auth: adminToken});
        assert.match(created.id, /^[a-f0-9]{24}$/);
        assert.deepEqual(await request('/pilot/review', 200, {body: review, auth: adminToken}),
            {id: created.id, created: false});
        assert.equal(await Entity.countDocuments(), 3);
        assert.equal(await Source.countDocuments(), 1);
        const titleCalls = [...connector.titleQueries];
        for (const [query, matchedBy] of [[release.title, 'title'], [release.alias, 'alias']]) {
            const result = await discover(query);
            assert.equal(result.source, 'OmniList');
            assert.deepEqual(result.results.map(row => [row.id, row.matchedBy]), [[created.id, matchedBy]]);
        }
        assert.deepEqual(connector.titleQueries, titleCalls);

        // Save a fixture account rating through the existing Website API.
        await request('/api/companion/v1/imports', 200, {auth: memberToken, body: {
            existing: 'conflict', rows: [{media: {id: created.id}, baseRevision: 0, patch: {rating: 8}}],
        }});
        const rating = async () => {
            const synced = await request('/api/companion/v1/sync?after=0', 200, {auth: memberToken});
            return synced.changes.find(row => row.value?.media?.id === created.id)?.value.rating;
        };
        assert.equal(await rating(), 8);

        const root = join(home, 'games');
        const fixture = join(root, 'copy');
        await mkdir(join(fixture, 'renpy'), {recursive: true});
        await mkdir(join(fixture, 'game'));
        await mkdir(join(home, 'saves'));
        await writeFile(join(fixture, 'renpy', 'bootstrap.py'), '# inert fixture\n');
        await writeFile(join(fixture, 'game', 'options.rpy'),
            `define config.name = "${release.title}"\ndefine config.version = "1.0.0"\n`);
        await operation('register', {path: root});
        assert.equal((await operation('scan')).detected, 1);
        const library = async () => {
            const [game, ...others] = (await operation('library')).media;
            assert.equal(others.length, 0);
            return game;
        };
        const original = await library();
        assert.equal(original.version, '1.0.0');
        await operation('catalog_link', {origin, media: original.id, entity: created.id});
        const refresh = () => operation('catalog_refresh', {media: original.id});
        await request('/pilot/refresh/' + created.id, 200, {auth: adminToken, body: {}});
        await refresh();
        assert.deepEqual((await library()).published, [{source: 'F95', version: '1.2.0', stale: 0}]);
        connector.updateAvailable = false;
        assert.equal((await request('/pilot/refresh/' + created.id, 503, {auth: adminToken, body: {}})).code,
            'connector_unavailable');
        await refresh();
        assert.deepEqual((await library()).published, [{source: 'F95', version: '1.2.0', stale: 1}]);
        connector.updateAvailable = true;
        connector.version = '1.3.0';
        await request('/pilot/refresh/' + created.id, 200, {auth: adminToken, body: {}});
        await refresh();
        const final = await library();
        assert.equal(final.version, original.version);
        assert.deepEqual(final.installations, original.installations);
        assert.deepEqual(final.providers, [{provider: 'F95', id: release.thread}]);
        assert.deepEqual(final.published, [{source: 'F95', version: '1.3.0', stale: 0}]);
        assert.equal(await rating(), 8);
        assert.deepEqual(connector.titleQueries, titleCalls);
        assert.deepEqual(connector.idQueries, [release.thread, release.thread, release.thread]);
        const detail = await request('/api/companion/v1/catalog/public/' + created.id, 200);
        assert.deepEqual(detail.externalRefs, [{provider: 'F95', domain: 'GAME', externalId: release.thread}]);
        await mongoose.disconnect();
        await assert.rejects(discover(release.title), /HTTP 503/);
        assert.deepEqual(connector.titleQueries, titleCalls);
        console.log(JSON.stringify({fixtureOnly: true, reviewedPagesCreated: 1, duplicateReviewReusedId: true,
            catalogTitleAndAliasReadback: true, titleDiscoveryCalls: titleCalls.length, exactIdRefreshCalls: connector.idQueries.length,
            cappedCatalogSearchDidNotFallBack: true,
            ambiguousAndUnavailableDistinguished: true, guestAndNonCuratorWritesDenied: true,
            staleReleaseRetainedOnFailure: true, publishedVersion: '1.3.0', installedVersion: final.version,
            sameInstallationAndAccountRatingPreserved: true}));
    } finally {
        if (server) await new Promise(resolve => server.close(resolve));
        await mongoose.disconnect();
        if (mongo) await mongo.stop();
        await rm(home, {recursive: true, force: true});
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
