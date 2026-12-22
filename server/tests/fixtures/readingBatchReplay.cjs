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
        return Response.json({data:{Page:{pageInfo:{hasNextPage:false},media:[
            {id:7301, format:'MANGA', countryOfOrigin:'JP', title:{english:variables.title},
                staff:{edges:[{role:'Story',node:{name:{full:'Example Different Writer'}}}]}},
            {id:7302, format:'MANGA', countryOfOrigin:'JP', title:{english:variables.title},
                synonyms:Array.from({length:26}, (_, index) => 'Authorized Alias ' + index),
                staff:{edges:[{role:'Story',node:{name:{full:'Example Confirmed Writer'}}}]}},
        ]}}})
    }
    if (url.origin === 'http://127.0.0.1:1' && url.origin === process.env.F95_INDEXER_URL) {
        const full = /^\/full\/(99021|99022)$/.exec(url.pathname)
        const id = full?.[1] ?? url.searchParams.get('ids')
        process.send({provider:'F95', title:id, path:url.pathname})
        if (url.pathname === '/fast' && id === '99022' && process.env.FIXTURE_F95_AUTH !== 'available') {
            return new Response('{}',{status:401})
        }
        if (url.pathname === '/fast' && ['99021','99022'].includes(id)) return Response.json({[id]:1700000000})
        if (full) return Response.json({name:'Synthetic F95 catalogue work',version:'1.1',description:'Synthetic public F95 synopsis.',
            status:'2',tags:'[42,50]',unknown_tags:'["Synthetic tag"]'})
        throw new Error('Unexpected F95 fixture request')
    }
    if (url.href === 'https://api.vndb.org/kana/vn' && process.env.FIXTURE_VNDB_LOOKUP === '1') {
        const {filters} = JSON.parse(options.body)
        process.send({provider:'VNDB',filters})
        if (JSON.stringify(filters) === JSON.stringify(['search','=','Synthetic VNDB Title'])) {
            return Response.json({more:false,results:[{id:'v99033',title:'Synthetic VNDB Title',
                aliases:['Synthetic VNDB Alias'],description:'Snapshot from the first lookup.',developers:[{name:'Example Studio'}]}]})
        }
        throw new Error('Unexpected VNDB request')
    }
    if (url.href === 'https://api.mangaupdates.com/v1/series/7209') {
        process.send({provider:'MANGAUPDATES',detail:'7209'})
        return Response.json({series_id:7209,title:'Moonlit Garden',type:'Manhwa',
            associated:[{title:'Garden Under the Moon'}],authors:[{name:'Fictional Author',type:'Author'}]})
    }
    if (!kitsu && !updates) throw new Error('Unexpected outbound fixture request')
    const title = kitsu ? url.searchParams.get('filter[text]') : JSON.parse(options.body).search
    process.send({provider:kitsu ? 'KITSU' : 'MANGAUPDATES', title, url:String(url), body:options.body})
    if (updates && title === 'Garden Under the Moon') return Response.json({total_hits:25,results:[
        {record:{series_id:7209,title:'Moonlit Garden',type:'Manhwa'}},
        {record:{series_id:7210,title:'Garden Under the Moon',type:'Novel'}}]})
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
