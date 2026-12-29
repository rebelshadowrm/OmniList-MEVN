const {test} = require('node:test')
const assert = require('node:assert/strict')
const {setTimeout:delay} = require('node:timers/promises')
const {api,withSite} = require('./fixtures/recoverySite.cjs')
const Device = require('../models/companionDevice')
const {answer,command} = require('../services/f95BrowserInput')

test('Browser assistance accepts only filtered game work and bounded results', () => {
    assert.deepEqual(command('search',{field:'creator',term:'Test studio',page:2}),{field:'creator',term:'Test studio',page:2})
    for (const args of [{term:'C:\\Games\\Test'},{term:'https://example.com'},{term:'/home/private'},{term:'a@work.test'},{term:'a',token:'x'},
        {field:'url'},{page:0},{page:11}]) {
        assert.throws(()=>command('search',{term:'a',field:'search',page:1,...args}))
    }
    assert.throws(()=>command('forum',{mode:'watched',term:'test',page:1}))
    assert.throws(()=>command('thread',{id:'../other',versions:[]}))
    assert.throws(()=>command('thread',{id:'12',versions:['.*']}))
    assert.throws(()=>command('read',{}))
    for (const item of [{cookie:'x'},{cover:'https://example.test/'},{tags:[{html:'form'}]},
        {title:'<script>'},{aliases:['token=private']}]) {
        assert.throws(()=>answer({operation:'search'},{items:[{thread_id:'101',title:'Test',...item}]}))
    }
    assert.throws(()=>answer({operation:'member'},{token:'x'}))
    assert.throws(()=>answer({operation:'thread',args:{id:'12'}},{id:'13',title:'Title',firstPostRead:true,clues:{}}))
})

test('Consent, two device roles, sign-in checks, scoped searches, cancellation and revocation', async () => {
    await withSite(async ({account,send,getOrigin,restart})=>{
        const a = await account('desktop-a'), b = await account('other-b')
        const call = (action,token,body={},status) => send(api+'/f95-browser/'+action,token,body,status)
        const connection = api+'/f95-connection'
        const put = (key,memberId,revision=0) => send(connection,key,{memberId,revision},200,undefined,'PUT')
        const begin = (interactive=true,revision=0) => call('start',a.desktop,{revision,interactive})
        const memberId = '55102'
        const raw = await fetch(getOrigin()+'/f95-connect')
        assert.ok((await raw.text()).includes('Checking for OmniList Browser'))
        assert.match(raw.headers.get('content-security-policy'),/frame-ancestors 'none'/)
        assert.equal((await send(api+'/capabilities')).f95Browser.revision,1)
        await call('start',null,{},401)
        await call('start',a.website,{},403)
        await call('start',a.browser,{},403)
        await call('claim',a.desktop,{},403)
        await call('start',a.desktop,{revision:0,interactive:true,cookie:'x'},400)
        assert.equal((await begin(false)).state,'unavailable')
        const first = await begin()
        assert.equal(first.state,'open')
        await call('claim',b.browser,{id:first.id},409)
        await call('status',b.desktop,{id:first.id}).then(x=>assert.equal(x.state,'unavailable'))
        await call('claim',a.browser,{id:first.id})
        await call('claim',a.browser,{id:first.id},409)
        await call('decide',a.browser,{id:first.id,failure:'declined'})
        assert.equal((await call('status',a.desktop,{id:first.id})).state,'declined')
        const slow = await begin()
        await call('claim',a.browser,{id:slow.id})
        await call('decide',a.browser,{id:slow.id,failure:'declined',retryAfter:300},400)
        await call('decide',a.browser,{id:slow.id,failure:'rate_limited',retryAfter:86401},400)
        await call('decide',a.browser,{id:slow.id,failure:'rate_limited',retryAfter:900})
        assert.deepEqual(await call('status',a.desktop,{id:slow.id}),{state:'rate_limited',retryAfter:900})
        const {id} = await begin()
        await call('claim',a.browser,{id})
        await call('decide',b.browser,{id,memberId},409)
        const {pair} = await call('decide',a.browser,{id,memberId})
        assert.match(pair,/^[0-9a-f]{32}$/)
        assert.equal((await call('listen',a.browser,{pair})).state,'pending')
        await call('activate',a.desktop,{id,pair},409)
        assert.equal((await send(connection,a.desktop)).memberId,null)
        await put(a.desktop,memberId)
        await call('activate',a.desktop,{id,pair})
        await call('activate',a.desktop,{id,pair},409)
        assert.equal((await call('listen',b.browser,{pair})).state,'unavailable')
        const ready = async () => {
            for (let attempt=0;attempt<40;++attempt) {
                if ((await begin(false,1)).pair===pair) return
                await delay(60)
            }
            assert.fail('extension did not register')
        }
        const listen = () => call('listen',a.browser,{pair})
        const receiving = listen()
        await ready()
        const args = {field:'search',term:'Harbor',page:1}
        const query = {pair,operation:'search',args}
        await call('lookup',a.desktop,{...query,args:{...args,path:'private'}},400)
        assert.equal((await call('lookup',b.desktop,query)).state,'unavailable')
        const pending = call('lookup',a.desktop,query)
        const request = await receiving
        assert.equal(request.operation,'search')
        assert.deepEqual(request.args,args)
        assert.equal(request.memberId,memberId)
        const data = {items:[{thread_id:'424',title:'Harbor',tags:['synthetic']}]}
        const reply = {pair,id:request.id,memberId,data}
        await call('result',b.browser,reply,409)
        await call('result',a.browser,{...reply,memberId:'7'},409)
        await call('result',a.browser,{...reply,data:{session:'x'}},400)
        await call('result',a.browser,reply)
        assert.deepEqual(await pending,{state:'ready',memberId,data})
        await call('result',a.browser,reply,409)
        const listenThread = listen()
        await ready()
        const page = call('lookup',a.desktop,{pair,operation:'thread',args:{id:'424',versions:[]}})
        const task = await listenThread
        const details = {id:'424',title:'Harbor',firstPostRead:true,clues:{},profiles:['patreon:studio']}
        await call('result',a.browser,{...reply,id:task.id,data:{...details,profiles:['https://bad.test']}},400)
        await call('result',a.browser,{...reply,id:task.id,data:details})
        assert.deepEqual((await page).data, details)
        assert.deepEqual(await require('../models/f95Credit').distinct('_id',{profiles:'patreon:studio'}),['424'])
        const credit = {id:'425',memberId,profiles:['itch:studio']}
        await call('credit',a.browser,credit,403)
        await call('credit',a.desktop,{...credit,memberId:'7'},409)
        await call('credit',a.desktop,{...credit,profiles:['itch:studio/game']},400)
        await call('credit',a.desktop,credit)
        assert.deepEqual(await require('../models/f95Credit').distinct('_id',{profiles:'itch:studio'}),['425'])
        const receiving2 = listen(), waiting = call('lookup',a.desktop,query)
        const second = await receiving2
        assert.deepEqual(await waiting,{state:'waiting',id:second.id})
        await call('cancel',a.desktop,{id:second.id})
        await call('result',a.browser,{...reply,id:second.id},409)
        await restart()
        const resume = await begin(true,1)
        assert.equal((await call('claim',a.browser,{id:resume.id,pair})).state,'resuming')
        assert.equal((await call('status',a.desktop,{id:resume.id})).pair,pair)
        assert.equal((await call('activate',a.desktop,{id:resume.id,pair})).state,'active')
        const third = listen()
        await ready()
        const lookup = call('lookup',a.desktop,{pair,operation:'member',args:{}})
        const check = await third
        await call('result',a.browser,{pair,id:check.id,failure:'rate_limited',retryAfter:1234})
        assert.deepEqual(await lookup,{state:'rate_limited',retryAfter:1234})
        const saved = await Device.findOne({owner:a.owner,clientId:'omnilist-desktop'}).select('+f95Browser').lean()
        assert.deepEqual(Object.keys(saved.f95Browser).sort(),['browser','pair','revision'])
        await send(connection,a.website,{revision:1},200,undefined,'DELETE')
        await put(a.desktop,memberId,2)
        assert.equal((await listen()).state,'unavailable')
        assert.equal((await begin(false,3)).state,'unavailable')
        await call('stop',a.browser,{pair})
        await Device.updateOne({owner:a.owner,clientId:'omnilist-browser'},{$set:{state:'revoked'}})
        assert.equal((await begin(true,3)).state,'unavailable')
        await call('listen',a.browser,{pair},403)
    })
})
