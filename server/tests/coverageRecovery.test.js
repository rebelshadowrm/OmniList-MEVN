const test = require('node:test')
const assert = require('node:assert/strict')
const {parse,lookup} = require('../utils/malDetail')
const {detailReference,savedProjection} = require('../services/savedWork')
const {canonicalEntityRef} = require('../utils/entityRef')

const ref=(provider,externalId)=>canonicalEntityRef({domain:'ANIME',provider,externalId})

test('MAL metadata requires matching canonical ID, keeps rating and skips reviews',async()=>{
    const html = `<meta property="og:url" content="https://myanimelist.net/anime/57/Test">
        <meta property="og:title" content="A &amp; B">
        <meta property="og:description" content="A story.">
        <meta property="og:image" content="https://cdn.myanimelist.net/images/anime/54/5678.jpg">
        <span itemprop="genre">Drama</span><div><span>Episodes:</span>13</div>
        <div><span>Rating:</span>R+ - Mature</div><div>Review text</div>`
    assert.throws(()=>parse('ANIME','5',html))
    await assert.rejects(lookup('ANIME','5/other'))
    const d=parse('ANIME','57',html)
    assert.equal(d.title.english,'A & B')
    assert.equal(d.description,'A story.')
    assert.equal(d.progressTotal,13)
    assert.equal(d.requiresAgeGate,true)
    assert.deepEqual(d.genres,['Drama'])
    assert.equal(d.entityRef.key,'MAL:ANIME:57')
})

test('an attached MAL record fills gaps without displacing AniList or changing totals',()=>{
    const mal=ref('MAL','57'), ani=ref('ANILIST','99')
    const work={id:'abc',title:'A',kind:'ANIME',aliases:[],externalRefs:[mal]}
    assert.equal(detailReference(work).key,mal.key)
    work.externalRefs.push(ani)
    assert.equal(detailReference(work).key,ani.key)
    const page=(r,detail)=>({_id:r.key,reference:r,mediaId:work.id,detail})
    const result=savedProjection({},work,ani,[page(ani,{progressTotal:12}),page(mal,{progressTotal:13,
        description:'Alternate',genres:['Drama'],requiresAgeGate:true})])
    assert.equal(result.progressTotal,12)
    assert.equal(result.description,'Alternate')
    assert.equal(result.requiresAgeGate,true)
    assert.equal(result.entityRef.key,ani.key)
})

test('only editorial metadata belonging to this exact work can be displayed',()=>{
    const work={id:'abc',kind:'MANGA',title:'A',aliases:[],externalRefs:[]}
    const page=id=>{
        const reference=canonicalEntityRef({domain:'MANGA',provider:'OMNILIST',externalId:id})
        return {_id:reference.key,reference,mediaId:'abc',detail:{description:id,requiresAgeGate:true,status:'FINISHED'}}
    }
    assert.equal(savedProjection({},work,null,[page('xyz')]).description,undefined)
    const d=savedProjection({},work,null,[page('xyz'),page('abc')])
    assert.equal(d.description,'abc')
    assert.equal(d.status,'FINISHED')
    assert.equal(d.requiresAgeGate,true)
})
