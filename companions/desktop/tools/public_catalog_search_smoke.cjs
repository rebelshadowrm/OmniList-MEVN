// Exercise the Website routes and Desktop CLI against a disposable local catalog.
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {mkdtemp, mkdir, rm, writeFile} = require('node:fs/promises');
const {createRequire} = require('node:module');
const {tmpdir} = require('node:os');
const {join, resolve} = require('node:path');

const [checkout, binary] = process.argv.slice(2);
if (!checkout || !binary) throw Error('Usage: node tools/public_catalog_search_smoke.cjs MEVN_CHECKOUT DESKTOP_CLI');
process.env.MONGOMS_RUNTIME_DOWNLOAD = 'false';
const load = createRequire(resolve(checkout, 'package.json'));
const mongoose = load('mongoose');
const express = load('express');
const {MongoMemoryServer} = load('mongodb-memory-server-core');
const Entity = load('./server/models/catalogEntity');
const Source = load('./server/models/entitySource');
const {Reference} = load('./server/models/companion');
const ID = n => n.toString(16).padStart(24, '0');

async function desktop(scratch, request) {
    const env = {...process.env};
    delete env.RENPY_PATH_TO_SAVES;
    const child = spawn(resolve(binary), ['--data', join(scratch, 'desktop'), '--renpy-save-root', join(scratch, 'saves'), '--stream'],
        {windowsHide: true, timeout: 25000, env});
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', text => stdout += text);
    child.stderr.setEncoding('utf8').on('data', text => stderr += text);
    child.stdin.end(JSON.stringify(request) + '\n');
    const [status] = await once(child, 'close');
    assert.equal(status, 0, stderr);
    return JSON.parse(stdout);
}

async function main() {
    const scratch = await mkdtemp(join(tmpdir(), 'omnilist-public-search-'));
    let mongo, server;
    try {
        // Explicit loopback binding for both services. No Website environment or credentials are loaded.
        mongo = await MongoMemoryServer.create({instance: {ip: '127.0.0.1'}});
        await mongoose.connect(mongo.getUri());
        await Promise.all([Entity.init(), Source.init(), Reference.init()]);
        await Entity.insertMany([
            {_id: ID(1), kind: 'VN', title: 'Fixture Harbor', aliases: [{title: 'Old Harbor'}],
                developer: 'Bright Studio', titleKeys: ['fixture harbor', 'old harbor', 'stale alias'], description: 'not a result field'},
            {_id: ID(2), kind: 'GAME', title: 'Fixture Harbor', developer: 'Other Studio', titleKeys: ['fixture harbor']},
            {_id: ID(3), title: 'Hidden Work', aliases: [{title: 'Fixture Harbor'}], titleKeys: ['fixture harbor', 'hidden work'],
                provisionalOwner: ID(90), localKey: 'private-key'},
            {_id: ID(4), title: 'Fixture Harbor', titleKeys: ['fixture harbor'], mergedInto: ID(1)},
            {_id: ID(5), kind: 'BOOK', title: 'Fixture Harbor', titleKeys: ['fixture harbor']},
            {_id: ID(6), title: 'Imported [Legacy]', aliases: [{title: 'Earlier + Name'}]},
            {_id: ID(7), kind: 'AVN', adult: 'adult', title: 'Mature Fixture', titleKeys: ['mature fixture']},
            {_id: ID(8), title: 'Fixture Meadow Redux', titleKeys: ['fixture meadow redux']},
            {_id: ID(9), title: 'Fixture Grove Redux', titleKeys: ['fixture grove redux']},
            {_id: ID(10), title: 'Fixture Grove', titleKeys: ['fixture grove']},
            ...Array.from({length: 18}, (_, i) => ({_id: ID(100 + i), title: 'Many Matches', titleKeys: ['many matches']})),
        ]);
        await Source.create({entityId: ID(1), source: 'F95', externalId: '932401', url: 'https://example.test/f95',
            linkedBy: ID(90), metadata: {aliases: ['Unapproved Source Alias'], privateSecret: 'source-internal'}});
        const {canonicalEntityRef} = load('./server/utils/entityRef');
        await Reference.create({...canonicalEntityRef({provider: 'VNDB', domain: 'GAME', externalId: 'v932402'}),
            owner: ID(90), mediaId: ID(1)});
        const snapshot = () => Promise.all([Entity.find().sort('_id').lean(), Source.find().sort('_id').lean(), Reference.find().sort('_id').lean()]);
        const before = await snapshot();
        const app = express();
        app.use('/api/catalog', load('./server/routes/api/companionGameDetail'));
        app.use('/api/companion/catalog', load('./server/routes/api/catalogResolve'));
        app.use('/api/companion/v1', load('./server/routes/api/companion'));
        server = app.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const origin = `http://127.0.0.1:${server.address().port}`;
        const search = (query, extra = '') => fetch(`${origin}/api/catalog/games/search?search=${encodeURIComponent(query)}${extra}`);
        const catalogSearch = (query, media) => desktop(scratch, {op: 'catalog_search', origin, query, media});
        const collision = await catalogSearch('ＦＩＸＴＵＲＥ   ＨＡＲＢＯＲ');
        assert.deepEqual(collision.result?.results.map(({id, developer, matchedBy}) => [id, developer, matchedBy]),
            [[ID(1), 'Bright Studio', 'title'], [ID(2), 'Other Studio', 'title']], collision.error);
        const alias = await catalogSearch('OLD    HARBOR');
        assert.deepEqual(alias.result?.results, [{id: ID(1), mediaType: 'GAME', kind: 'VN',
            title: {userPreferred: 'Fixture Harbor'}, developer: 'Bright Studio', matchedBy: 'alias', matchedAlias: 'Old Harbor'}], alias.error);
        for (const term of ['Hidden Work', 'Unapproved Source Alias', 'Stale Alias', 'Absent Work', 'Fixture']) {
            const response = await search(term);
            assert.equal(response.status, 200);
            assert.deepEqual(await response.json(), {results: [], more: false});
        }
        assert.deepEqual((await catalogSearch('Absent Work')).result, {results: [], more: false});
        assert.deepEqual((await (await search('EARLIER  + NAME')).json()).results.map(r => r.id), [ID(6)]);
        assert.deepEqual((await (await search('IMPORTED [LEGACY]')).json()).results.map(r => r.id), [ID(6)]);
        assert.equal((await (await search('Mature Fixture')).json()).results.length, 0);
        assert.equal((await catalogSearch('Mature Fixture')).result.results.length, 1);
        const many = await (await search('Many Matches')).json();
        assert.equal(many.results.length, 16);
        assert.equal(many.more, true);
        for (const term of ['', 'a'.repeat(201), '火'.repeat(67), 'https://example.test/path', 'a\nvalue']) {
            assert.equal((await search(term)).status, 400);
        }
        assert.equal((await search('Valid', '&search=Duplicate')).status, 400);
        assert.equal((await search('Fixture Harbor')).headers.get('cache-control'), 'no-store');
        assert.equal((await fetch(`${origin}/api/catalog/games/${ID(3)}`)).status, 404);
        assert.equal((await fetch(`${origin}/api/catalog/games/${ID(99)}`)).status, 404);
        assert.equal((await (await fetch(`${origin}/api/catalog/games/${ID(4)}`)).json()).id, ID(1));
        for (const route of ['/api/catalog/games/', '/api/companion/v1/catalog/public/']) {
            const detail = await (await fetch(origin + route + ID(1))).json();
            assert.deepEqual(detail.externalRefs, [{provider: 'F95', domain: 'GAME', externalId: '932401'}]);
        }
        for (const path of ['/api/companion/catalog/resolve', '/api/companion/v1/catalog/match']) {
            const response = await fetch(origin + path, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}'});
            assert.equal(response.status, 401);
        }

        const root = join(scratch, 'games');
        for (const [folder, title] of [['alias-copy', 'Old Harbor'], ['collision-copy', 'Fixture Harbor']]) {
            const game = join(root, folder);
            await mkdir(join(game, 'renpy'), {recursive: true});
            await mkdir(join(game, 'game'));
            await writeFile(join(game, 'renpy', 'bootstrap.py'), '# inert fixture');
            await writeFile(join(game, 'game', 'options.rpy'), `define config.name = "${title}"\n`);
        }
        for (const [folder, stem] of [
            ['spaced-copy', 'FixtureMeadowRedux'],
            ['underscored-copy', 'Fixture_Grove_Redux'],
            ['numbered-edition', 'Fixture_Grove_Season2'],
        ]) {
            const launcherCopy = join(root, folder);
            await mkdir(join(launcherCopy, 'renpy'), {recursive: true});
            await mkdir(join(launcherCopy, 'game'));
            await writeFile(join(launcherCopy, 'renpy', 'bootstrap.py'), '# inert fixture');
            await writeFile(join(launcherCopy, 'game', 'script.rpyc'), 'opaque compiled fixture');
            await writeFile(join(launcherCopy, stem + '.exe'), 'MZ');
        }
        await mkdir(join(scratch, 'saves'));
        assert.ok((await desktop(scratch, {op: 'register', path: root})).result);
        assert.equal((await desktop(scratch, {op: 'scan'})).result?.detected, 5);
        const library = async () => (await desktop(scratch, {op: 'library'})).result;
        const scanned = await library();
        assert.equal(scanned.media.length, 5);
        assert.ok(scanned.media.every(game => !game.catalog && game.providers.length === 0));
        const launcher = scanned.entries.find(entry => entry.detectedTitle === 'FixtureMeadowRedux');
        assert.equal(launcher.details.titleSource, 'launcher stem');
        assert.deepEqual((await catalogSearch(launcher.detectedTitle)).result, {results: [], more: false});
        const spaced = (await catalogSearch(launcher.detectedTitle, launcher.media)).result;
        assert.equal(spaced.variantQuery, 'Fixture Meadow Redux');
        assert.deepEqual(spaced.results.map(row => row.id), [ID(8)]);
        const underscored = scanned.entries.find(entry => entry.detectedTitle === 'Fixture_Grove_Redux');
        assert.deepEqual((await catalogSearch(underscored.detectedTitle)).result, {results: [], more: false});
        const spacedUnderscores = (await catalogSearch(underscored.detectedTitle, underscored.media)).result;
        assert.equal(spacedUnderscores.variantQuery, 'Fixture Grove Redux');
        assert.deepEqual(spacedUnderscores.results.map(row => row.id), [ID(9)]);
        const numbered = scanned.entries.find(entry => entry.detectedTitle === 'Fixture_Grove_Season2');
        assert.deepEqual((await catalogSearch(numbered.detectedTitle, numbered.media)).result, {results: [], more: false});
        assert.ok((await library()).media.every(game => !game.catalog && game.providers.length === 0));
        const chosen = scanned.media.find(game => game.title === 'Old Harbor');
        const other = scanned.media.find(game => game.title === 'Fixture Harbor');
        const link = (media, entity) => desktop(scratch, {op: 'catalog_link', origin, media, entity});
        assert.equal((await link(chosen.id, alias.result.results[0].id)).result?.id, ID(1));
        assert.match((await link(other.id, ID(1))).error, /already linked to a different game/);
        const linked = await library();
        assert.equal(linked.media.length, 5);
        assert.deepEqual(linked.media.find(game => game.id === chosen.id).providers,
            [{provider: 'F95', id: '932401'}]);
        assert.ok(!linked.media.find(game => game.id === other.id).catalog);
        assert.deepEqual(await snapshot(), before);
        await mongoose.disconnect();
        assert.equal((await search('Fixture Harbor')).status, 503);
        assert.match((await catalogSearch('Fixture Harbor')).error, /HTTP 503/);
        console.log(JSON.stringify({freshDesktopInstalls: 5, collisionCandidates: 2, approvedAliasCandidates: 1,
            launcherSpacingCandidates: 1, underscoreSpacingCandidates: 1, numberedEditionHeld: true,
            reviewedLinks: 1, duplicateLinkRejected: true, noHitHttp: 200, serviceFailureHttp: 503,
            protectedResolverHttp: 401, publicIdLookupPreserved: true, websiteDataUnchanged: true}));
    } finally {
        if (server) await new Promise(resolve => server.close(resolve));
        await mongoose.disconnect();
        if (mongo) await mongo.stop();
        await rm(scratch, {recursive: true, force: true});
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
