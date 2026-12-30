const test = require('node:test')
const assert = require('node:assert/strict')
const {withSite} = require('./fixtures/recoverySite.cjs')
const User = require('../models/user/user')
const Item = require('../models/mediaListItem')
const Entity = require('../models/catalogEntity')
const {Page} = require('../models/pageArchive')

test('comparison uses two visible lists, exact identities and the signed-in viewer’s content preferences', async () => {
    await withSite(async ({account,send}) => {
        const viewer = await account('compare-a')
        const other = await account('compare-b')
        const a = await User.findById(viewer.owner)
        const b = await User.findById(other.owner)
        const path = '/api/profile/' + b.userName + '/compare'
        await send(path,null,undefined,401)
        await send(path,other.website,undefined,400)
        assert.deepEqual(await send(path,viewer.website),{works:[],facets:[]})
        const works = await Entity.create([
            {kind:'MANGA',title:'Shared series'},
            {kind:'GAME',title:'Visible game',adult:'non-adult',developer:'Known studio'},
            {kind:'GAME',title:'Gated game',adult:'adult',classifications:['VN']},
            {kind:'GAME',title:'Unclassified game'},
            {kind:'GAME',title:'Unpublished game',provisionalOwner:b._id},
        ])
        await Page.create({_id:'fixture',mediaId:works[0]._id,reference:{},detail:{
            genres:['Action'],tags:[{name:'Space Opera'}],creators:[{name:'Author Two'}],
            staff:{edges:[{role:'Story',node:{name:{userPreferred:'A. Author'}}}]},
        }})
        const row = (user,idx,rating) => ({user:user._id,catalogEntityId:works[idx]._id,mediaType:works[idx].kind,
            rating,title:'Old name',notes:'private text',companion:{resumeChapter:487,source:'personal location'}})
        const legacy = {title:'Identical names',mediaType:'ANIME',mediaId:23}
        await Item.collection.insertMany([
            row(a,0,9.5),row(b,0,8),row(a,1,-1),row(b,1,0),row(a,2,6),row(b,2,8),row(b,3,7),row(b,4,4),
            {...legacy,user:a._id,source:'ANILIST',rating:9},{...legacy,user:b._id,source:'MAL',rating:6},
            {...legacy,user:b._id,source:'ANILIST',rating:7,companionPrivate:true,title:'Hidden name'},
            {...legacy,user:a._id,source:'MAL',rating:8,companionPrivate:true,title:'Hidden name'},
            {...legacy,user:b._id,source:'OMNILIST',mediaType:'GAME',title:'No game identity'},
        ])
        const report = await send(path+'?includeAdult=true',viewer.website)
        assert.equal(report.works.length,4)
        const series = report.works.find(item => item.title === 'Shared series')
        assert.equal(series.you,9.5)
        assert.equal(series.them,8)
        assert.deepEqual(series.facets.map(i=>report.facets[i].name).sort(),['A. Author','Action','Author Two','Space Opera'])
        const game = report.works.find(item => item.title === 'Visible game')
        assert.equal(game.you,null)
        assert.equal(game.them,null)
        assert.equal(report.works.filter(item=>item.type==='ANIME' && ('you' in item) !== ('them' in item)).length,2)
        assert.doesNotMatch(JSON.stringify(report),/private text|personal location|Hidden name|Gated|Unclassified|Unpublished|companion|notes|resumeChapter/)
        await User.updateOne({_id:a._id},{$set:{showAdultGames:true}})
        assert.equal((await send(path,viewer.website)).works.length,4)
        const adult = await send(path+'?includeAdult=true',viewer.website)
        assert.equal(adult.works.length,6)
        assert.equal(adult.works.find(item=>item.title==='Gated game').type,'VN')
        // One canonical work can absorb a legacy alias. Two competing work IDs cannot.
        const media = await Entity.create([{kind:'ANIME',title:'First edition'},{kind:'ANIME',title:'Later edition'}])
        const imported = {...legacy,source:'ANILIST',mediaId:92}
        await Item.collection.insertMany([
            {...imported,user:a._id,rating:9,catalogEntityId:media[0]._id},
            {...imported,user:b._id,rating:7},
        ])
        const match = (await send(path,viewer.website)).works.find(item => item.title === 'First edition')
        assert.equal(match.you,9)
        assert.equal(match.them,7)
        await Item.collection.insertOne({...imported,user:a._id,rating:6,catalogEntityId:media[1]._id})
        const ambiguous = await send(path,viewer.website)
        assert.equal(ambiguous.works.filter(item => item.type === 'ANIME' && 'them' in item && 'you' in item).length,0)
        await User.updateOne({_id:b._id},{$set:{profilePrivate:true}})
        await send(path,viewer.website,undefined,404)
    })
})
