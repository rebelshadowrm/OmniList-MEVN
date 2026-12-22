const test = require('node:test')
const assert = require('node:assert/strict')
const https = require('node:https')
const {EventEmitter} = require('node:events')
const express = require('express')
const cookieParser = require('cookie-parser')
const {anilistProfile, tmdbPerson, tmdbCharacter, biography, numericId, profilePage} = require('../utils/creditProfiles')

function anilistMock(t, handle) {
    t.mock.method(https, 'request', (url, options, callback) => {
        const req = new EventEmitter()
        let payload
        req.write = body => { payload = JSON.parse(body) }
        req.end = () => queueMicrotask(() => {
            const response = new EventEmitter()
            response.statusCode = 200
            callback(response)
            response.emit('data', JSON.stringify({data: handle(payload)}))
            response.emit('end')
        })
        return req
    })
}

function tmdbMock(t, handle) {
    const previous = process.env.TMDB_API_KEY
    process.env.TMDB_API_KEY = 'fixture-key'
    t.after(() => { if (previous === undefined) delete process.env.TMDB_API_KEY; else process.env.TMDB_API_KEY = previous })
    t.mock.method(https, 'get', (url, options, callback) => {
        const req = new EventEmitter()
        queueMicrotask(() => {
            const response = new EventEmitter()
            response.statusCode = 200
            callback(response)
            response.emit('data', JSON.stringify(handle(new URL(url))))
            response.emit('end')
        })
        return req
    })
}

const media = (id, type = 'ANIME', isAdult = false) => ({id, type, isAdult, genres: [], title: {english: `Title ${id}`}, coverImage: {large: ''}, startDate: {year: 2026}})
const character = (id, extra = {}) => ({id, name: {full: 'Character', native: 'Native', alternative: []}, image: {}, visibility: {nodes: [{isAdult: false}]}, ...extra})

test('profile identities and pagination reject malformed inputs without making provider requests', () => {
    for (const value of ['../1', '1?key=x', 0, -1, 2147483648]) assert.throws(() => numericId(value), {status: 400})
    for (const value of [0, 101, '1.5', 'text']) assert.throws(() => profilePage(value), {status: 400})
    assert.equal(numericId('95011'), 95011)
    assert.equal(profilePage('2'), 2)
    assert.equal(biography('Public ~!secret!~\n**Name**<br>Next'), 'Public [Spoiler hidden]\nName\nNext')
})

test('character profiles connect anime/manga and voice actors without revealing mature appearances', async t => {
    let calls = 0
    anilistMock(t, () => {
        calls++
        return {Character: character(701, {media: {pageInfo: {hasNextPage: true}, edges: [
            {id: 1, node: media(1), characterRole: 'MAIN', voiceActors: [{id: 900, name: {full: 'Voice Actor'}, image: {}, languageV2: 'Japanese'}]},
            {id: 2, node: media(2, 'MANGA'), characterRole: 'SUPPORTING'},
            {id: 3, node: media(3, 'ANIME', true)},
        ]}})}
    })
    const profile = await anilistProfile('character', 701)
    assert.deepEqual(profile.groups.appearances.items.map(item => item.path), ['/anime/1', '/manga/2'])
    assert.equal(profile.groups.appearances.items[0].connections[0].path, '/person/anilist/900')
    assert.equal(profile.groups.appearances.pageInfo.hasNextPage, true)
    assert.equal((await anilistProfile('character', 701, {mature: 'include'})).groups.appearances.items.length, 3)
    assert.equal(calls, 1, 'raw cache must be filtered separately for each mature setting')
})

test('adult-only character portraits and biographies are gated even after an opted-in request populates the cache', async t => {
    anilistMock(t, () => ({Character: character(702, {description: 'Hidden profile', visibility: {nodes: [{isAdult: true}]}, media: {edges: []}})}))
    assert.equal((await anilistProfile('character', 702, {mature: 'include'})).name, 'Character')
    await assert.rejects(anilistProfile('character', 702), {status: 403, code: 'MATURE_CONFIRMATION_REQUIRED'})
})

test('staff profiles separate voice roles from staff credits and query only supported edge fields', async t => {
    anilistMock(t, payload => {
        assert.match(payload.query, /staffMedia\(page:\$page/)
        assert.doesNotMatch(payload.query.split('staffMedia(')[1], /characterRole/)
        assert.equal(payload.variables.page, 2)
        return {Staff: {id: 703, name: {full: 'Person'}, image: {}, primaryOccupations: ['Voice actor'],
            characterMedia: {edges: [{id: 11, node: media(1), characterRole: 'MAIN', staffRole: '0', characters: [{id: 701, name: {full: 'Character'}}]}]},
            staffMedia: {edges: [{id: 12, node: media(2, 'MANGA'), staffRole: 'Story & Art'}]}}}
    })
    const profile = await anilistProfile('person', 703, {page: 2})
    assert.equal(profile.groups.voice.items[0].role, 'main')
    assert.equal(profile.groups.voice.items[0].connections[0].path, '/character/anilist/701')
    assert.equal(profile.groups.staff.items[0].role, 'Story & Art')
    assert.equal(profile.groups.staff.items[0].path, '/manga/2')
})

test('TMDB person credits span movies/TV, preserve multiple jobs, filter mature titles, and paginate', async t => {
    tmdbMock(t, url => {
        assert.match(url.pathname, /\/person\/704$/)
        assert.equal(url.searchParams.get('append_to_response'), 'combined_credits,external_ids')
        return {id: 704, name: 'Actor', imdb_id: 'nm0000001', combined_credits: {
            cast: [...Array.from({length: 25}, (_, index) => ({id: index + 1, media_type: index % 2 ? 'tv' : 'movie',
                title: `Movie ${index}`, name: `Show ${index}`, credit_id: `credit-${index}`, character: 'Role', release_date: '2026-01-01', first_air_date: '2026-01-01'})),
            {id: 99, title: 'Hidden', media_type: 'movie', adult: true, credit_id: 'hidden-credit'}],
            crew: [{id: 1, title: 'Movie', media_type: 'movie', job: 'Director', credit_id: 'director'}, {id: 1, title: 'Movie', media_type: 'movie', job: 'Writer', credit_id: 'writer'}],
        }}
    })
    const first = await tmdbPerson(704)
    assert.equal(first.groups.acting.items.length, 24)
    assert.equal(first.groups.acting.pageInfo.hasNextPage, true)
    assert.ok(first.groups.acting.items.some(item => item.path.startsWith('/tv/')))
    assert.ok(first.groups.acting.items.some(item => item.path.startsWith('/movies/')))
    assert.equal(first.groups.crew.items.length, 2)
    assert.equal(first.links[1].url, 'https://www.imdb.com/name/nm0000001/')
    const second = await tmdbPerson(704, {page: 2})
    assert.equal(second.groups.acting.items.length, 1)
    assert.equal(second.groups.acting.pageInfo.hasNextPage, false)
})

test('screen character pages use the exact title credit and preserve actor identity', async t => {
    tmdbMock(t, url => ({id: 705, title: 'Film', adult: false, credits: {cast: [
        {id: 10, name: 'Actor A', character: 'Alex', credit_id: 'credit-actor-a'},
        {id: 11, name: 'Actor B', character: 'Alex', credit_id: 'credit-actor-b'},
    ]}}))
    const profile = await tmdbCharacter('movie', 705, 'credit-actor-b')
    assert.equal(profile.name, 'Alex')
    assert.equal(profile.groups.appearances.items[0].connections[0].path, '/person/tmdb/11')
    assert.equal(profile.groups.appearances.items[0].path, '/movies/705')
    await assert.rejects(tmdbCharacter('movie', 705, 'missing-credit'), {status: 404})
})

test('profile HTTP routes reject invalid providers and mature bypasses before fetching upstream', async t => {
    let requests = 0
    anilistMock(t, () => { requests++; return {Character: character(706, {media: {edges: []}})} })
    const app = express()
    app.use(express.json(), cookieParser())
    app.use('/api/credits', require('../routes/api/credits'))
    app.use('/api/catalog', require('../routes/api/catalog'))
    const server = app.listen(0, '127.0.0.1')
    await new Promise(resolve => server.once('listening', resolve))
    t.after(() => new Promise(resolve => server.close(resolve)))
    const base = `http://127.0.0.1:${server.address().port}`
    assert.equal((await fetch(`${base}/api/credits/unknown/person/1`)).status, 400)
    assert.equal((await fetch(`${base}/api/credits/anilist/character/not-an-id`)).status, 400)
    const blocked = await fetch(`${base}/api/credits/anilist/character/706?mature=include`, {headers: {cookie: 'omnilist_mature=forged'}})
    assert.equal(blocked.status, 403)
    assert.equal(requests, 0)
    const response = await fetch(`${base}/api/credits/anilist/character/706`)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    assert.equal((await response.json()).name, 'Character')
    assert.equal(requests, 1)
})

test('TV guest characters resolve through the exact credit and reject cross-title credit substitutions', async t => {
    tmdbMock(t, url => url.pathname.includes('/credit/')
        ? {id: 'guest-credit', credit_type: 'cast', media_type: 'tv', media: {id: 707, character: 'Guest role'}, person: {id: 31, name: 'Guest actor'}}
        : {id: Number(url.pathname.split('/').pop()), name: 'Series', credits: {cast: []}})
    const profile = await tmdbCharacter('tv', 707, 'guest-credit')
    assert.equal(profile.name, 'Guest role')
    assert.equal(profile.groups.appearances.items[0].connections[0].path, '/person/tmdb/31')
    await assert.rejects(tmdbCharacter('tv', 708, 'guest-credit'), {status: 404})
})
