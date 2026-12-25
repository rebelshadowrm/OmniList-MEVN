// Replay the frozen Desktop title batch on loopback with disposable data.
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {createHash} = require('node:crypto');
const {once} = require('node:events');
const {mkdir, readFile, realpath, writeFile} = require('node:fs/promises');
const {createRequire} = require('node:module');
const {dirname, isAbsolute, join, resolve, relative, sep} = require('node:path');

const [checkout, binary, frozen, evidence, destination] = process.argv.slice(2);
if (!destination) throw Error('Usage: node tools/public_catalog_pilot.cjs WEBSITE CLI FROZEN QUEUE_EVIDENCE OUTPUT_DIR');
const output = resolve(destination);
process.env.MONGOMS_RUNTIME_DOWNLOAD = 'false';
const load = createRequire(resolve(checkout, 'package.json'));
const mongoose = load('mongoose');
const express = load('express');
const {MongoMemoryServer} = load('mongodb-memory-server-core');
const Entity = load('./server/models/catalogEntity');
const Source = load('./server/models/entitySource');
const anchorId = '665000000000000000000003';
const titleKey = title => title.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');
const fixture = name => readFile(join(checkout, 'shared', 'companion', 'v1', 'fixtures', `catalog-resolve.${name}.json`), 'utf8').then(JSON.parse);

async function desktop(request) {
    const env = {...process.env};
    delete env.RENPY_PATH_TO_SAVES;
    const child = spawn(resolve(binary), ['--data', join(output, 'desktop'), '--renpy-save-root', join(output, 'saves'), '--stream'],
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
    const within = relative(await realpath(resolve(__dirname, '../artifacts')), await realpath(dirname(output)));
    if (within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) {
        throw Error('Use a new output directory within ignored artifacts/');
    }
    const input = await readFile(frozen);
    const batch = JSON.parse(input.toString('utf8'));
    assert.equal(batch.length, 12);
    assert.equal(new Set(batch.map(row => row.position)).size, batch.length);
    for (const row of batch) {
        assert.ok(/^https:\/\/vndb\.org\/v[1-9]\d*$/.test(row.publicEvidence));
        assert.ok(row.publicTitle.trim() && Buffer.byteLength(row.publicTitle) <= 200);
        assert.ok(!/[\\/:\r\n\t@]/.test(row.publicTitle));
    }
    const anchor = JSON.parse(await readFile(evidence, 'utf8'));
    const reviewed = batch.find(row => row.position === anchor.position);
    assert.ok(reviewed && anchor.title === reviewed.publicTitle);
    assert.equal(reviewed.publicEvidence, `https://vndb.org/${anchor.vndbId}`);
    assert.ok(anchor.developer && new URL(anchor.publisherEvidence).protocol === 'https:');
    const seed = await fixture('seed');
    const reference = (await fixture('response')).items.find(item => item.key.startsWith('game:f95:') && item.state === 'exact');
    const control = seed.games.find(game => game._id === reference.omniListId);
    const f95Id = reference.key.split(':')[2];
    assert.ok(seed.sources.some(source => source.provider === 'F95' && source.externalId === f95Id && source.entityId === control._id));

    await mkdir(output);
    await mkdir(join(output, 'saves'));
    let mongo, server;
    try {
        mongo = await MongoMemoryServer.create({instance: {ip: '127.0.0.1'}});
        await mongoose.connect(mongo.getUri());
        await Entity.insertMany(seed.games);
        await Source.insertMany(seed.sources.map(({provider, ...source}) => ({...source, source: provider, url: 'https://example.test/catalog-fixture'})));
        const app = express();
        app.use('/api/catalog', load('./server/routes/api/companionGameDetail'));
        app.use('/api/companion/catalog', load('./server/routes/api/catalogResolve'));
        server = app.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const origin = `http://127.0.0.1:${server.address().port}`;
        const search = query => desktop({op: 'catalog_search', origin, query});
        const detail = async id => {
            const response = await fetch(`${origin}/api/catalog/games/${id}`);
            assert.equal(response.status, 200);
            return response.json();
        };
        const covered = await search(control.title);
        assert.deepEqual(covered.result?.results.map(row => row.id), [control._id], covered.error);
        const known = await detail(control._id);
        assert.equal(known.title.userPreferred, control.title);
        assert.ok(known.externalRefs.some(ref => ref.domain === 'GAME' && ref.provider === 'F95' && ref.externalId === f95Id));
        const alias = await search(control.aliases[0].title);
        assert.deepEqual(alias.result?.results.map(row => [row.id, row.matchedBy]), [[control._id, 'alias']], alias.error);
        assert.deepEqual((await search('Pilot Empty Control ZLTX')).result, {results: [], more: false});
        assert.equal((await fetch(origin + '/api/companion/catalog/resolve', {method: 'POST'})).status, 401);
        await mongoose.disconnect();
        assert.match((await search(control.title)).error, /HTTP 503/);
        await mongoose.connect(mongo.getUri());
        assert.deepEqual(await search(control.title), covered);

        async function replay() {
            const rows = [];
            for (const row of batch) {
                const {result, error} = await search(row.publicTitle);
                const candidates = (result?.results ?? []).map(({id, matchedBy}) => ({id, matchedBy}));
                rows.push({position: row.position, candidates,
                    status: error ? 'failed' : result.more || candidates.length > 1 ? 'ambiguous' : candidates.length ? 'candidate' : 'empty',
                    ...(error && {error})});
            }
            return rows;
        }
        const seedOnly = await replay();
        assert.ok(seedOnly.every(row => row.status === 'empty'));
        // The sole supplemental record is an evidence-backed local test anchor. It has no production OmniList ID.
        await Entity.create({_id: anchorId, title: anchor.title, kind: 'VN', developer: anchor.developer, titleKeys: [titleKey(anchor.title)]});
        await Source.create({entityId: anchorId, source: 'VNDB', externalId: anchor.vndbId, url: reviewed.publicEvidence});
        const withPublicAnchor = await replay();
        const candidate = withPublicAnchor.find(row => row.position === reviewed.position);
        assert.deepEqual(candidate.candidates, [{id: anchorId, matchedBy: 'title'}]);
        assert.ok(withPublicAnchor.filter(row => row !== candidate).every(row => row.status === 'empty'));
        const exact = await detail(anchorId);
        assert.equal(exact.title.userPreferred, anchor.title);
        assert.deepEqual(exact.externalRefs, [{provider: 'VNDB', domain: 'GAME', externalId: anchor.vndbId}]);

        // Link only a synthetic local installation after independent publisher and exact-ID review.
        const game = join(output, 'control-game');
        await mkdir(join(game, 'renpy'), {recursive: true});
        await mkdir(join(game, 'game'));
        await writeFile(join(game, 'renpy', 'bootstrap.py'), '# inert fixture\n');
        await writeFile(join(game, 'game', 'options.rpy'), `define config.name = ${JSON.stringify(anchor.title)}\n`);
        assert.ok((await desktop({op: 'register', path: game})).result);
        assert.equal((await desktop({op: 'scan'})).result.detected, 1);
        const before = (await desktop({op: 'library'})).result.media;
        assert.equal(before.length, 1);
        assert.deepEqual(before[0].providers, []);
        assert.equal((await desktop({op: 'catalog_link', origin, media: before[0].id, entity: anchorId})).result?.id, anchorId);
        const linked = (await desktop({op: 'library'})).result.media;
        assert.deepEqual(linked[0].providers, [{provider: 'VNDB', id: anchor.vndbId}]);
        const counts = (rows, sharedRecords) => ({sharedRecords,
            candidates: rows.filter(row => row.status === 'candidate').length,
            emptyUnseeded: rows.filter(row => row.status === 'empty').length,
            failed: rows.filter(row => row.status === 'failed').length,
            ambiguous: rows.filter(row => row.status === 'ambiguous').length});
        const summary = {frozenTitles: batch.length, inputSha256: createHash('sha256').update(input).digest('hex'),
            seedOnly: counts(seedOnly, seed.games.length),
            withPublicAnchor: counts(withPublicAnchor, seed.games.length + 1),
            controls: {coveredTitle: true, approvedAlias: true, syntheticF95ExactId: true, genuineEmpty: true,
                protectedResolverHttp: 401, unavailableHttp: 503, retryRecovered: true, reviewedVndbOnlyFixtureLinks: 1}, reviewedPersonalLinks: 0};
        await writeFile(join(output, 'results.private.json'), JSON.stringify({seedOnly, withPublicAnchor, anchor}, null, 2) + '\n');
        await writeFile(join(output, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
        console.log(JSON.stringify(summary));
    } finally {
        if (server) await new Promise(resolve => server.close(resolve));
        await mongoose.disconnect();
        if (mongo) await mongo.stop();
    }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
