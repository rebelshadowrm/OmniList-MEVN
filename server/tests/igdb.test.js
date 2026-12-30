const test=require('node:test')
const assert=require('node:assert/strict')
const igdb=require('../providers/igdb')
const {publicImage}=require('../services/pageArtwork')
const {verifiedGameSource}=require('../services/gamePageDetails')

function game(id,extra={}){
    return {id,name:'Puzzle '+id,slug:'puzzle-'+id,game_type:0,summary:'A console game',
        genres:[{id:9,name:'Puzzle'}],platforms:[{name:'Nintendo Switch'}],first_release_date:1633132800,
        age_ratings:[{organization:{name:'ESRB'},rating_category:{rating:'E'}}],
        involved_companies:[{developer:true,company:{name:'Maker'}}],total_rating:87.25,total_rating_count:54,
        ...extra}
}
const env={IGDB_CLIENT_ID:'testid',IGDB_CLIENT_SECRET:'testsecret'}
function fixture(items,calls=[],expired=false){
    let attempts=0
    return igdb.createIgdbProvider(async(url,init)=>{
        if(url==='https://id.twitch.tv/oauth2/token'){
            assert.equal(init.body.get('client_secret'),env.IGDB_CLIENT_SECRET)
            return {access_token:'access'+(++attempts),expires_in:3600}
        }
        assert.equal(url,'https://api.igdb.com/v4/games')
        assert.equal(init.headers.Authorization,'Bearer access'+attempts)
        calls.push(init.body)
        if(expired && attempts===1)throw Object.assign(Error('expired'),{status:401})
        return items
    },(_,fn)=>fn(),env)
}

test('IGDB validates formats, age, external ID, artwork and credentials, then reuses the same record for detail',async()=>{
    const calls=[]
    const provider=fixture([game(16,{cover:{image_id:'co123'},websites:[{url:'https://store.steampowered.com/app/620/'}]}),
        game(17,{genres:[{id:34,name:'Visual Novel'}]}),game(18,{game_type:1}),game(19,{age_ratings:[]}),
        game(20,{age_ratings:[{organization:{name:'PEGI'},rating_category:{rating:'18'}}]}),
        game(21,{slug:'bad/slug'})],calls,true)
    const result=await provider.browse({search:'foo";limit 500; "',genre:['puzzle']})
    assert.deepEqual(result.results.map(r=>r.externalId),['16'])
    assert.equal(calls.length,2)
    assert.ok(!calls[0].includes('limit 500;'))
    const record=await provider.detail('16',{allAges:true})
    assert.equal(record.metadata.developer,'Maker')
    assert.equal(record.metadata.steamAppId,'620')
    assert.equal(publicImage(record.metadata.image),record.metadata.image)
    assert.equal(igdb.publicUrl(record),'https://www.igdb.com/games/puzzle-16')
    assert.equal(verifiedGameSource({...record,lastSuccessAt:new Date()}),true)
    assert.equal(verifiedGameSource({...record,externalId:'17',lastSuccessAt:new Date()}),false)
    assert.equal(calls.length,2)
    await assert.rejects(provider.detail('19',{allAges:true}),{status:404})
    await assert.rejects(provider.detail('1;limit 2'),{status:400})
    assert.deepEqual((await provider.browse({includeAdult:true})).results.map(r=>r.externalId),['16','19','20'])
    await assert.rejects(igdb.createIgdbProvider(()=>assert.fail(),(_,fn)=>fn(),{}).browse(),{status:503})
})

test('IGDB results paginate independently of local age filtering and never treat multiple storefronts as a match',async()=>{
    const calls=[]
    const p=fixture(Array.from({length:21},(_,i)=>game(i+1,{websites:[
        {url:'https://store.steampowered.com/app/620/'},{url:'https://store.steampowered.com/app/621/'}]})),calls)
    const page=await p.browse({page:2,sort:'score'})
    assert.equal(page.results.length,20)
    assert.equal(page.more,true)
    assert.equal(page.results[0].metadata.steamAppId,undefined)
    assert.match(calls[0],/sort total_rating desc; limit 21; offset 20;/)
})
