const assert = require('node:assert/strict')
const {test} = require('node:test')
const {withSite} = require('./fixtures/recoverySite.cjs')
const Item = require('../models/mediaListItem')
const Entity = require('../models/catalogEntity')
const Source = require('../models/entitySource')
const {sourceIdentity} = require('../utils/gameInput')

test('profile pages filter and sort the visible list before slicing and compress long results', () =>
    withSite(async ({send,account,getOrigin})=>{
        const {owner,website}=await account('page-owner')
        const viewer=await account('page-visitor')
        const profile='/api/profile/page-owner'
        const [vn,game]=await Entity.create([
            {title:'Visual',kind:'GAME',adult:'adult'},
            {title:'Arcade',kind:'GAME',adult:'non-adult'},
        ])
        const ref=sourceIdentity('F95','764572')
        await Source.create({...ref,entityId:vn._id,lastSuccessAt:new Date(),metadata:{
            title:'Verified novel',threadId:ref.externalId,threadUrl:ref.url,sourceType:'14',
            tags:['Male protagonist','Gated'],description:'A synopsis',
        }})
        await Item.insertMany([
            ...Array.from({length:85},(_,i)=>({user:owner,title:'Series '+i,mediaType:'ANIME',
                status:i<41?'completed':'watching',source:'ANILIST',externalId:String(i+1),progress:i,
                progressTotal:i<3?100:0,rating:i===1?9.5:i===2?9:-1,genres:i%2?['Action']:['Drama']})),
            {user:owner,title:'Private',mediaType:'MANGA',genres:['Secret'],companionPrivate:true},
            {user:owner,title:'Reader',mediaType:'MANGA',status:'reading',progressUnit:'chapters',
                progress:0,companion:{resumeChapter:'Ch. 90',completedChapter:'Ch. 5',progressOrigin:'reader'}},
            ...[game,vn].map(work=>({user:owner,title:'Old name',mediaType:'GAME',catalogEntityId:work._id})),
        ])
        const read=(params='',token=null)=>send(profile+'?page=1&'+params,token)
        assert.equal((await send(profile+'?header=1')).rows,undefined)
        const cardStates=await send('/api/media-list/'+owner+'?cards=true&mediaType=MANGA&source=ANILIST',website)
        assert.equal(cardStates.length,2)
        assert.ok(cardStates.some(card=>card.progress===90))
        assert.ok(cardStates.every(card=>!card.companion && !card.title && !card.user))
        const first=await read('sort=progress')
        assert.equal(first.count,87)
        assert.equal(first.rows.length,40)
        assert.equal(first.more,true)
        assert.equal(first.rows[0].progress,84)
        const second=await send(profile+'?page=2&sort=progress')
        assert.equal(second.rows[0].progress,44)
        assert.equal(new Set([...first.rows,...second.rows].map(r=>r._id)).size,80)
        const final=await send(profile+'?page=3&sort=progress')
        assert.equal(final.more,false)
        assert.equal(final.rows.length,7)
        assert.equal((await read('medium=anime&status=completed')).count,41)
        assert.equal((await read('medium=anime&genre=Action')).count,42)
        assert.equal((await read('medium=anime&withTotal=true')).count,3)
        assert.deepEqual((await read('medium=anime&rating=9-plus&sort=rating')).rows.map(r=>r.rating),[9.5,9])
        assert.equal((await read('search=series-84')).rows[0].title,'Series 84')
        assert.equal((await read('medium=manga')).rows[0].progress,5)
        assert.equal((await read('sort=progress',website)).rows[0].progress,90)
        assert.deepEqual((await read('medium=manga')).genres,[])
        assert.equal((await read('medium=vn&includeAdult=true')).count,0)
        assert.equal((await read('medium=vn',viewer.website)).count,0)
        const visible=await read('medium=vn&includeAdult=true',viewer.website)
        assert.equal(visible.count,1)
        assert.equal(visible.rows[0].title,'Verified novel')
        assert.ok(visible.genres.includes('Gated'))
        assert.equal((await read('medium=game',website)).count,1)
        assert.equal((await read('medium=vn&links=review',website)).count,0)
        assert.equal((await read('medium=vn&source=f95',website)).count,1)
        const result=await fetch(getOrigin()+profile+'?page=1',{headers:{'Accept-Encoding':'gzip'}})
        assert.equal(result.headers.get('content-encoding'),'gzip')
        assert.equal((await result.json()).rows.length,40)
    }))
