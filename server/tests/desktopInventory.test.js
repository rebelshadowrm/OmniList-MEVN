const {test} = require('node:test')
const assert = require('node:assert/strict')
const {withSite,api} = require('./fixtures/recoverySite.cjs')
const Device = require('../models/companionDevice')

test('Desktop inventory is strict, current, session-bound and visible only to the paired account Browser',()=>withSite(async ({account,send,restart}) => {
    const a = await account('inventory-owner')
    const b = await account('inventory-other')
    const path = api + '/desktop-inventory'
    const capturedAt = new Date().toISOString()
    const row = {externalId:'8601',installed:true,played:true,ambiguous:false,saveOnly:false,
        version:'0.9.1',playedVersion:'0.8.0',playedAt:capturedAt,playedStatus:'completed'}
    const body = {revision:1,capturedAt,complete:false,records:[row]}
    const publish = (payload,status=200,token=a.desktop) => send(path,token,payload,status,undefined,'PUT')
    const get = (token=a.browser,status=200) => send(path,token,undefined,status)
    assert.equal((await get()).reason,'not-connected')
    const evidence = token => send(api+'/game-cleanup-evidence',token,{threads:['8601']},token===a.website ? 403 : 200)
    const before = await evidence(a.desktop)
    assert.deepEqual(before,{revision:1,ownerId:a.owner,rows:[{thread:'8601',state:'missing'}]})
    assert.deepEqual(await evidence(a.browser),before)
    await evidence(a.website)
    await get(a.desktop,403)
    await get(a.website,403)
    await publish(body,403,a.browser)
    await publish(body,403,a.website)
    for (const patch of [{path:'C:\\secret'},{version:'C:\\games'},{save:'s'},{played:false},{version:'secret=123'},
        {saveOnly:true},{externalId:86},{externalId:'8601/'},{playedStatus:'planning'},{playedStatus:'unknown'}]) {
        await publish({...body,records:[{...row,...patch}]},400)
    }
    await publish({...body,records:[row,row]},400)
    await publish({...body,capturedAt:'2021-01-01T00:00:00.000Z'},400)
    const receipt = await publish(body)
    assert.deepEqual(receipt,{revision:1,ownerId:a.owner,count:1,capturedAt})
    await publish(body)
    await publish({...body,capturedAt:new Date(Date.parse(capturedAt)-1000).toISOString(),records:[]},409)
    await restart()
    const result = await get()
    assert.deepEqual(result.records,[row])
    assert.equal(result.complete,false)
    assert.equal(result.ownerId,a.owner)
    assert.deepEqual((await get(b.browser)).records,[])
    const filter = {owner:a.owner,clientId:'omnilist-desktop'}
    assert.equal((await Device.findOne(filter).lean()).desktopInventory,undefined)
    await Device.updateOne(filter,{$set:{'desktopInventory.receivedAt':new Date(0)}})
    assert.equal((await get()).reason,'stale')
    await publish({...body,complete:true,records:[]})
    assert.equal((await get()).complete,true)
    await Device.updateOne(filter,{$set:{state:'revoked'}})
    assert.equal((await get()).reason,'not-connected')
    await publish(body,403)
}))
