const test = require('node:test')
const assert = require('node:assert/strict')
const {createVndbProvider} = require('../utils/vndbProvider')
const {ownerAccount,publicProfile} = require('../utils/accountResponses')

test('age-filtered discovery and previews use release ages and exclude adult editions', async () => {
    const requests = []
    const provider = createVndbProvider(async (_,request) => {
        requests.push(JSON.parse(request.body))
        return {results:[{id:'v111',title:'Example title'}], more:false}
    })
    await provider.browse('',1,false)
    await provider.browse('Title',1,false)
    const result = await provider.publicDetail('v111')
    assert.equal(result.allAges,true)
    for (const request of requests) {
        assert.equal(request.filters[0],'and')
        const releases=request.filters.filter(f=>f[0]==='release')
        assert.deepEqual(releases[0],['release','=', ['and',['minage','=',0],['official','=',1]]])
        assert.deepEqual(releases[1],['release','!=',['or',['minage','=',18],['has_ero','=',1]]])
    }
    await provider.browse('Title',2,true)
    assert.deepEqual(requests[3].filters,['search','=','Title'])
    assert.equal(requests[3].page,2)
})
test('game display preference stays with its owner',()=>{
    const user={userName:'example',showAdultGames:true}
    assert.equal(ownerAccount(user).showAdultGames,true)
    assert.equal(publicProfile(user).showAdultGames,undefined)
})

test('discovery resolves exact content tags, uses remote ordering and hides spoilers',async()=>{
    const requests=[]
    const provider=createVndbProvider(async (url,options)=>{
        const body=JSON.parse(options.body)
        requests.push(body)
        if (url.endsWith('/tag')) return {results:[
            {id:'g100',name:'Mystery',category:'cont'},{id:'g200',name:'Comedy',category:'cont'},
        ]}
        return {results:[{title:'Sample',id:'v11',tags:[
            {name:'Mystery',category:'cont',spoiler:0,rating:2},
            {name:'Twist',category:'cont',spoiler:2,rating:1},
            {name:'Hidden',category:'ero',spoiler:0,rating:3},
        ]}]}
    })
    const result=await provider.browse('',1,false,{genre:['mystery'],exclude:['comedy'],sort:'score'})
    assert.deepEqual(result.results[0].metadata.tags,['Mystery'])
    assert.equal(requests[1].sort,'rating')
    assert.equal(requests[1].reverse,true)
    assert.deepEqual(requests[1].filters.slice(-2),[['tag','=','g100'],['tag','!=','g200']])
    assert.deepEqual(await provider.browse('',1,true,{genre:['mys']}),{results:[],more:false})
})
