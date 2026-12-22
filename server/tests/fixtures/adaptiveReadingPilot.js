'use strict'

const {once} = require('node:events')
const express = require('express')
const {randomUUID} = require('node:crypto')
const {createAdaptiveReadingLookup} = require('../../services/adaptiveReadingLookup')

const TITLE = {
    primary:'Fixture Airship',
    publisher:'Fixture Publisher',
    fallback:'Fixture Desert Scribe',
    imported:'Fixture Market Lantern',
    native:'골목 등불',
    duplicate:'Fixture Rain Ledger',
    blocked:'Fixture Waiting Archive',
    sameAuthor:'Fixture Twin Academy',
    private:'Fixture Unshared Reading',
}
const publisher = {provider:'WEBTOON',externalId:'8101'}
const anilist = (id, title, format = 'MANGA') =>
    ({id,mediaType:'MANGA',format,title:{userPreferred:title},creators:[{name:'Fixture Creator',role:'author'}]})
const fallback = (provider, externalId, title, others = {}) =>
    ({provider, externalId, title, kind:'MANHWA', format:'MANHWA', creators:[{name:'Fixture Creator',role:'author'}], ...others})

function createFixtureAdapters(events = []) {
    return {
        async lookupLocal(reference) {
            events.push({provider:'OMNILIST',reference})
            return reference.provider===publisher.provider && reference.externalId===publisher.externalId ?
                [{provider:'OMNILIST',externalId:'Edition1',title:TITLE.publisher,kind:'WEBCOMIC',format:'WEBCOMIC',publisherRefs:[publisher]}] : []
        },
        async lookupAniList(title) {
            events.push({provider:'ANILIST',title})
            const english = title.toLowerCase()
            if (title===TITLE.blocked) throw new Error('fixture upstream outage')
            if (english===TITLE.primary.toLowerCase()) return {media:[anilist(6001,TITLE.primary)]}
            if (title===TITLE.sameAuthor) return {media:[anilist(6002,title),anilist(6003,title,'ONE_SHOT')]}
            if (title===TITLE.native) return {media:[{...anilist(6004,TITLE.imported),synonyms:[TITLE.native]}]}
            if (title===TITLE.duplicate) return {media:[anilist(6005,title),anilist(6005,title)]}
            return {media:[]}
        },
        async lookupFallback(title) {
            const providers = ['KITSU','MANGAUPDATES']
            // Each adapter dispatch is independent. The real fallback adapter fans out the same way.
            const results = await Promise.all(providers.map(async provider=>{
                events.push({provider,title})
                if (title===TITLE.blocked) return {provider,state:'unavailable',candidates:[]}
                if (provider==='KITSU' && title===TITLE.fallback) return {provider,state:'candidates',
                    candidates:[fallback(provider,'6010',title)]}
                if (provider==='MANGAUPDATES' && title===TITLE.sameAuthor) return {provider,state:'candidates',
                    candidates:[fallback(provider,'6011',title,{creator:'Fixture Creator',format:'ONE_SHOT'})]}
                return {provider,state:'unmatched',candidates:[]}
            }))
            const candidates=results.flatMap(result=>result.candidates)
            return {state:results.every(result=>result.state==='unavailable')?'unavailable':candidates.length?'candidates':'unmatched',
                candidates,providers:results.map(({provider,state})=>({provider,state}))}
        },
    }
}

const pilotRequest = () => ({items:[
    {key:'linked',title:'Fixture Already Linked',linked:{provider:'ANILIST',externalId:'91'}},
    {key:'publisher',title:TITLE.publisher,publisherRef:publisher,privateSource:true},
    {key:'primary',title:TITLE.primary},
    {key:'duplicate-title',title:TITLE.primary.toLowerCase()+'  ',aliases:[TITLE.primary]},
    {key:'fallback',title:TITLE.fallback},
    {key:'alias',title:TITLE.imported,aliases:[TITLE.native,TITLE.native]},
    {key:'same-author',title:TITLE.sameAuthor},
    {key:'duplicate-record',title:TITLE.duplicate},
    {key:'private',title:TITLE.private,privateSource:true},
    {key:'blocked',title:TITLE.blocked},
]})

async function createAdaptiveFixtureServer() {
    // Only mounted by tests, never the production router. Never contacts a provider or opens a real database.
    const accountToken=randomUUID(), events=[]
    const {resolveReadingBatch:lookup}=createAdaptiveReadingLookup(createFixtureAdapters(events))
    const app=express()
    app.post('/api/companion/v1/reading-lookup-fixture',express.json({limit:'24kb'}),async (req,res)=>{
        res.set('Cache-Control','private, no-store')
        if (req.get('Authorization')!=='Bearer '+accountToken) return res.status(401).json({code:'unauthorized'})
        try { res.json(await lookup(req.body)) }
        catch (error) { res.status(error.status??500).json({code:error.code??'fixture_error'}) }
    })
    const server=app.listen(0,'127.0.0.1')
    await once(server,'listening')
    const origin='http://127.0.0.1:'+server.address().port
    const close=async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}
    return {origin,accountToken,events,close}
}

module.exports = {TITLE,createFixtureAdapters,pilotRequest,createAdaptiveFixtureServer}
