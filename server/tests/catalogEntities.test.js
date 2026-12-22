const test = require('node:test')
const assert = require('node:assert/strict')

const {
    canonicalMediaEntityRef,
    favoriteMediaKey,
    mergeFavoriteMediaCollections,
    normalizeFavoriteMedia,
} = require('../utils/catalogEntities')

test('internal game identity survives legacy numeric IDs and VN/AVN classification', () => {
    const id = '123456789012345678901234'
    const vn = {catalogEntityId: id, mediaId: 17, mediaType: 'VN', source: 'VNDB', subjectId: 17}
    const avn = {catalogEntityId: id, mediaType: 'AVN', source: 'F95', sourceId: '294820'}
    assert.equal(canonicalMediaEntityRef(vn).key, `OMNILIST:GAME:${id}`)
    assert.equal(mergeFavoriteMediaCollections([vn], [avn]).length, 1)
    assert.equal(normalizeFavoriteMedia(vn).mediaType, 'GAME')
})

test('canonicalMediaEntityRef derives provider/domain/id for books', () => {
    const entityRef = canonicalMediaEntityRef({
        mediaType: 'book',
        id: 'OL15626917W',
    })

    assert.deepEqual(entityRef, {
        provider: 'OPENLIBRARY',
        domain: 'BOOK',
        externalId: 'OL15626917W',
        key: 'OPENLIBRARY:BOOK:OL15626917W',
    })
})

test('normalizeFavoriteMedia adds canonical entityRef to legacy anime favorite', () => {
    const favorite = normalizeFavoriteMedia({
        id: 123,
        mediaType: 'ANIME',
        title: {
            english: 'Example',
        },
    })

    assert.equal(favorite.source, 'ANILIST')
    assert.equal(favorite.sourceId, '123')
    assert.equal(favorite.entityRef.key, 'ANILIST:ANIME:123')
})

test('normalizeFavoriteMedia ignores AniList source-material values when deriving provider', () => {
    const favorite = normalizeFavoriteMedia({
        id: 16498,
        mediaType: 'ANIME',
        source: 'MANGA',
        title: {
            english: 'Attack on Titan',
        },
    })

    assert.equal(favorite.source, 'ANILIST')
    assert.equal(favorite.entityRef.key, 'ANILIST:ANIME:16498')
})

test('mergeFavoriteMediaCollections de-duplicates legacy and canonical favorites', () => {
    const merged = mergeFavoriteMediaCollections(
        [{
            id: 123,
            mediaType: 'ANIME',
        }],
        [{
            id: 123,
            mediaType: 'ANIME',
            source: 'ANILIST',
            entityRef: {
                provider: 'ANILIST',
                domain: 'ANIME',
                externalId: '123',
                key: 'ANILIST:ANIME:123',
            },
        }]
    )

    assert.equal(merged.length, 1)
    assert.equal(favoriteMediaKey(merged[0]), 'ANILIST:ANIME:123')
})
