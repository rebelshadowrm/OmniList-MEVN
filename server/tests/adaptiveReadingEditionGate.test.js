'use strict'

const {test} = require('node:test')
const assert = require('node:assert/strict')
const {createAdaptiveReadingLookup} = require('../services/adaptiveReadingLookup')

const oversummoned = 'Oversummoned, Overpowered, and Over It!'
const pick = 'Pick Me Up'
const amagami = 'Amagami serialization or one-shot'
const manga = (id,title,format='MANGA',creators=[],publisherRefs=[]) =>
    ({id,title:{english:title},kind:format,format,creators,publisherRefs})
const alternative = (provider,externalId,title,format,extra={}) =>
    ({provider,externalId,title,kind:format,format,...extra})
const byline = (name,role='artist') => ({name,role})
const pair = (provider,externalId) => ({provider,externalId})
const proposal = (title,id) => ({title,key:id})

test('offline edition audit: ambiguous works and apparent singleton matches never become linked or exact', async()=>{
    const calls=[]
    // Public audit examples, with synthetic negative controls where indicated. Only one
    // candidate is visible under the normal primary title; the alias-side fixture
    // separately models the full editions and a deliberately repeated credit.
    const {resolveReadingBatch}=createAdaptiveReadingLookup({
        async lookupAniList(title){
            calls.push(['primary',title])
            if(title===oversummoned) return [manga(185434,title,'MANGA',[byline('Tsugutoku')])]
            if(title===oversummoned+' Edition Review') return [
                manga(134141,title,'MANGA',[byline('Mukojima Kamome')]),
                manga(185434,title,'MANGA',[byline('Tsugutoku')]),
                manga(801003,title,'LIGHT_NOVEL',[byline('Tsugutoku')]), // synthetic shared illustrator
            ]
            if(title===amagami) return [
                manga(802001,title,'MANGA',[byline('Fixture Amagami Author','author')]),
                manga(802002,title,'ONE_SHOT',[byline('Fixture Amagami Author','author')]),
            ]
            return []
        },
        async lookupFallback(title){
            calls.push(['fallback',title])
            return title===pick ? {state:'candidates',candidates:[
                alternative('KITSU','36488','A Queen of the Night','MANGA',{aliases:[pick],
                    creators:[byline('Makito Inoue','story and art')]}),
                alternative('MANGAUPDATES','59049915845',pick+'!','MANHWA',
                    {aliases:[pick+', Infinite Gacha'],creators:[byline('Hermod','original story')]}),
            ]} : {state:'unmatched',candidates:[]}
        },
    })
    const audit=await resolveReadingBatch({items:[
        proposal(oversummoned,'singleton-wrong-edition'),
        proposal(oversummoned+' Edition Review','three-editions'),
        proposal(pick,'mixed-alias'),
        proposal(amagami,'chapterless'),
    ]})
    const [singleton,three,mixed,chapterless]=audit.items
    assert.equal(singleton.state,'candidate')
    assert.deepEqual(singleton.candidates.map(c=>[c.externalId,c.evidence]),[['185434','name']],
        'one result from the primary catalog is not a verified identity')
    assert.equal(calls.filter(([,title])=>title===oversummoned).length,1,
        'preserve bounded normal lookup; title-only singleton does not need an automatic provider sweep')
    assert.equal(three.state,'ambiguous')
    assert.deepEqual(three.candidates.map(c=>[c.externalId,c.format]),[
        ['134141','MANGA'],['185434','MANGA'],['801003','LIGHT_NOVEL']])
    assert.equal(mixed.state,'ambiguous')
    assert.deepEqual(mixed.candidates.map(c=>[c.provider,c.externalId]),[['KITSU','36488'],['MANGAUPDATES','59049915845']])
    assert.equal(chapterless.state,'ambiguous')
    assert.deepEqual(chapterless.candidates.map(c=>c.format),['MANGA','ONE_SHOT'])
    const held=audit.items.filter(r=>['candidate','ambiguous'].includes(r.state)).length
    const falseApprovals=audit.items.filter(r=>r.identity||['linked','exact'].includes(r.state)).length
    assert.deepEqual({held,falseApprovals},{held:4,falseApprovals:0})
})

test('offline publisher ID audit: only one locally verified work may settle identity',async()=>{
    const title='Independent catalog controls'
    const refs={
        safe:pair('WEBTOON','119001'),
        clash:pair('WEBTOON','119002'),
        provisional:pair('WEBTOON','119003'),
        external:pair('WEBTOON','119004'),
        sameNumberWrongIssuer:pair('TAPAS','119005'),
    }
    const candidate=(id,reference,extra={}) =>
        alternative('OMNILIST',id,title,'WEBCOMIC',{publisherRefs:[reference],...extra})
    const trafficked = []
    const {resolveReadingBatch}=createAdaptiveReadingLookup({
        async lookupLocal(reference){
            if(reference.externalId===refs.safe.externalId) return [
                candidate('verified-edition',refs.safe),candidate('verified-edition',refs.safe)]
            if(reference.externalId===refs.clash.externalId) return [
                candidate('conflict-first',refs.clash),candidate('conflict-second',refs.clash)]
            if(reference.externalId===refs.provisional.externalId) return [
                candidate('unverified',refs.provisional,{provisional:true})]
            if(reference.externalId===refs.sameNumberWrongIssuer.externalId) return [
                candidate('other-issuer',pair('WEBTOON',refs.sameNumberWrongIssuer.externalId))]
            return []
        },
        async lookupAniList(query){
            trafficked.push(['primary',query])
            return [manga(901001,query,'MANGA',[],[refs.external])]
        },
        async lookupFallback(query){
            trafficked.push(['fallback',query])
            return {state:'unmatched',candidates:[]}
        },
    })
    const {items,metrics}=await resolveReadingBatch({items:[
        {...proposal(title,'exact'),publisherRef:refs.safe,privateSource:true},
        {...proposal(title,'conflict'),publisherRef:refs.clash,privateSource:true},
        {...proposal(title,'provisional'),publisherRef:refs.provisional,privateSource:true},
        {...proposal(title,'issuer'),publisherRef:refs.sameNumberWrongIssuer,privateSource:true},
        {...proposal(title,'external'),publisherRef:refs.external},
    ]})
    assert.deepEqual(items.map(row=>row.state),['exact','ambiguous','private_pending','private_pending','candidate'])
    assert.equal(items[0].identity.externalId,'verified-edition')
    assert.equal(items[1].reason,'publisher_conflict')
    assert.equal(items[4].candidates[0].evidence,'publisher_id','even the provider-asserted ID remains review evidence')
    assert.equal(metrics.localExact,1)
    assert.deepEqual(trafficked,[['primary',title]],'untested private titles never leave the local catalog adapter')
    const approvals=items.filter(r=>r.state==='exact')
    assert.deepEqual({verified:approvals.length,held:items.length-approvals.length,
        falseApprovals:approvals.filter(r=>r.key!=='exact').length},{verified:1,held:4,falseApprovals:0})
})
