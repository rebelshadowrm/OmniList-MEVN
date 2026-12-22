const assert = require('node:assert/strict')
const {mkdtemp, writeFile, unlink, rmdir} = require('node:fs/promises')
const {tmpdir} = require('node:os')
const path = require('node:path')
const {test} = require('node:test')
const {canonicalEntityRef} = require('../utils/entityRef')
const {lookup} = require('../services/listImportCatalog')

const ref = (provider, domain, externalId) => canonicalEntityRef({provider, domain, externalId})

test('offline catalog distinguishes exact IDs, ambiguous links, misses and unavailable kinds', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'omnilist-import-catalog-'))
    const file = path.join(directory, 'catalog.json')
    const previous = process.env.OMNILIST_IMPORT_CATALOG_FILE
    const primary = ref('MAL', 'ANIME', 31)
    const alias = ref('ANILIST', 'ANIME', 91)
    const sameNumber = ref('ANILIST', 'ANIME', 31)
    const conflict = ref('MAL', 'ANIME', 55)
    const conflictAlias = ref('ANILIST', 'ANIME', 77)
    const unknown = ref('MAL', 'ANIME', 999)
    const missingKind = ref('ANILIST', 'MANGA', 91)
    const refs = [primary, alias, sameNumber, conflict, conflictAlias, unknown, missingKind]
    try {
        delete process.env.OMNILIST_IMPORT_CATALOG_FILE
        const bundledAnime = ref('MAL', 'ANIME', 48)
        const bundledManga = ref('ANILIST', 'MANGA', 30481)
        const bundled = await lookup([bundledAnime, bundledManga])
        assert.equal(bundled.get(bundledAnime.key).state, 'matched')
        assert.equal(bundled.get(bundledManga.key).state, 'matched')
        process.env.OMNILIST_IMPORT_CATALOG_FILE = path.join(directory, 'missing.json')
        assert.equal((await lookup(refs)).get(primary.key).state, 'catalog_unavailable')
        await writeFile(file, JSON.stringify({format: 'omnilist.import-catalog.v1', source: 'synthetic test', kinds: ['ANIME'], works: [
            {mediaType: 'ANIME', title: 'One work', mal: 31, anilist: 91},
            {mediaType: 'ANIME', title: 'Different work', anilist: 31},
            {mediaType: 'ANIME', title: 'Conflicting A', mal: 55, anilist: 77},
            {mediaType: 'ANIME', title: 'Conflicting B', mal: 55, anilist: 78},
        ]}))
        process.env.OMNILIST_IMPORT_CATALOG_FILE = file
        const hit = await lookup(refs)
        assert.equal(hit.get(primary.key).work.key, hit.get(alias.key).work.key)
        assert.notEqual(hit.get(primary.key).work.key, hit.get(sameNumber.key).work.key)
        assert.equal(hit.get(conflict.key).state, 'ambiguous')
        assert.equal(hit.get(conflictAlias.key).state, 'ambiguous')
        assert.equal(hit.get(unknown.key).state, 'no_match')
        assert.equal(hit.get(missingKind.key).state, 'catalog_unavailable')
    } finally {
        if (previous === undefined) delete process.env.OMNILIST_IMPORT_CATALOG_FILE
        else process.env.OMNILIST_IMPORT_CATALOG_FILE = previous
        await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error })
        await rmdir(directory)
    }
})
