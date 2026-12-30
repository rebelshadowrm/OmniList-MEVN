const test = require('node:test')
const assert = require('node:assert/strict')
const {archiveArtwork} = require('../services/pageArtwork')
const {Artwork} = require('../models/pageArchive')

test('legacy AniList content types must match a decodable raster, never HTML or a truncated signature',async t=>{
    const png=await require('sharp')({create:{width:8,height:8,channels:3,background:'white'}}).png().toBuffer()
    const stored=[]
    t.mock.method(Artwork,'findOne',()=>({sort:()=>({select:()=>({lean:async()=>null})})}))
    t.mock.method(Artwork,'updateOne',async(_,update)=>stored.push(update.$setOnInsert))
    t.mock.method(global,'fetch',async url=>new Response(
        url.endsWith('html.jpg')?'<!doctype html>':url.endsWith('partial.jpg')?png.subarray(0,20):png,
        {headers:{'content-type':'image/jpeg'}}))
    const detail={coverImage:{large:'https://s4.anilist.co/character/ok.jpg',
        medium:'https://s4.anilist.co/character/partial.jpg',extraLarge:'https://s4.anilist.co/character/html.jpg'},
        bannerImage:'https://cdn.mangaupdates.com/image/other.jpg'}
    const art=await archiveArtwork(detail)
    assert.equal(stored.length,1)
    assert.equal(stored[0].mime,'image/png')
    assert.equal(art.filter(a=>a.path).length,1)
    assert.match(detail.coverImage.large,/^\/api\/catalog\/artwork\//)
})
