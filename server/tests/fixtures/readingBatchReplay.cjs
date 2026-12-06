// This preload is used only by the isolated acceptance test. Any unexpected
// outbound fetch fails without contacting the network.
const {Server} = require('node:http')
const listen = Server.prototype.listen
Server.prototype.listen = function (...args) {
    this.once('listening', () => process.send({port:this.address().port}))
    return listen.apply(this, args)
}

const fixtures = {
    'Cold Fixture': [['7101', 'Cold Fixture', 'manga', ['Cold Alias']]],
    'Wrong Format Fixture': [['7102', 'Wrong Format Fixture', 'novel']],
    'Rate Limited Fixture': [['7103', 'Rate Limited Fixture', 'manga']],
    'Connector Tie Fixture': [
        ['7104', 'Connector Tie Fixture', 'manga', ['First Edition Fixture']],
        ['7105', 'Connector Tie Fixture', 'manga', ['Second Edition Fixture']],
    ],
}
const longTitle = 'When the Royal Archivist Leaves the Capital, the Apprentices Inherit More Than an Empty Library: ' +
    'A Chronicle of the Books That Travelled across the Sea, the Hidden Histories of the Seven Islands, ' +
    'and the Readers Who Brought Their Stories Home before the First Snow'

global.fetch = async (input, options) => {
    const url = new URL(input)
    const kitsu = url.origin === 'https://kitsu.io' && url.pathname === '/api/edge/manga'
    const updates = url.origin === 'https://api.mangaupdates.com' && url.pathname === '/v1/series/search'
    if (url.href === 'https://graphql.anilist.co/') {
        const {variables} = JSON.parse(options.body)
        process.send({provider:'ANILIST', title:variables.title, url:String(url), body:options.body})
        return Response.json({data:{Page:{media:[{id:7301, format:'MANGA', countryOfOrigin:'JP',
            title:{english:variables.title}}]}}})
    }
    if (!kitsu && !updates) throw new Error('Unexpected outbound fixture request')
    const title = kitsu ? url.searchParams.get('filter[text]') : JSON.parse(options.body).search
    process.send({provider:kitsu ? 'KITSU' : 'MANGAUPDATES', title, url:String(url), body:options.body})
    if (title === 'Unavailable Review Fixture') return new Response('{}', {status:503})
    if (title === process.env.FIXTURE_HOLD_TITLE) await new Promise(() => {})
    if (title === 'Rate Limited Fixture' && process.env.FIXTURE_KEEP_RATE_LIMIT === '1') {
        return new Response('{}', {status:429, headers:{'retry-after':'60'}})
    }
    return Response.json(kitsu ? {data:(fixtures[title] ?? []).map(([id, canonicalTitle, subtype, abbreviatedTitles]) => ({
        id, type:'manga', attributes:{canonicalTitle, subtype, abbreviatedTitles},
    }))} : {results:title === 'Wrong Format Fixture' ? [{record:{series_id:7201, title:longTitle, type:'Manga',
        associated:[{title}]}}] : []})
}
