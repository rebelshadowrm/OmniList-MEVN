const test = require('node:test')
const assert = require('node:assert/strict')
const {withSite,api} = require('./fixtures/recoverySite.cjs')
const User = require('../models/user/user')
const Connection = require('../models/f95Connection')
const path = api + '/f95-connection'

test('F95 belongs to the owner across Desktop grants and restarts. Only Desktop can report a member.', async () => {
    await withSite(async ({account,send,restart,getOrigin}) => {
        const a = await account('linked-f95'), b = await account('other-f95')
        const put = (token,body,status=200) => send(path,token,body,status,undefined,'PUT')
        const read = token => send(path,token)
        const check = (token,body,status=200) => send(path+'/check',token,body,status)
        const remove = (token,revision,status=200) => send(path,token,{revision},status,undefined,'DELETE')
        const candidate = {memberId:'817261',revision:0}
        const empty = {ownerId:a.owner,memberId:null,revision:0,linkedAt:null,checkedAt:null}
        assert.deepEqual(await read(a.desktop),empty)
        await send(path,null,undefined,401)
        await send(path,a.browser,undefined,403)
        for (const token of [a.website, a.browser]) {
            await put(token,candidate,403)
            await check(token,candidate,403)
        }
        for (const bad of [{...candidate,ownerId:b.owner},{...candidate,cookie:'excluded'},{...candidate,memberId:'0'},
            {...candidate,memberId:'0123'},{...candidate,memberId:123},{...candidate,revision:-1},{memberId:'1111'}])
            await put(a.desktop,bad,400)
        await check(a.desktop,candidate,409)
        const linked = await put(a.desktop,candidate)
        assert.equal(linked.revision,1)
        assert.equal(linked.memberId,candidate.memberId)
        assert.ok(linked.linkedAt && linked.checkedAt)
        assert.deepEqual(await read(a.website),linked)
        assert.deepEqual(await read(b.desktop),{...empty,ownerId:b.owner})
        assert.ok(!JSON.stringify(await User.findById(a.owner).lean()).includes('f95Connection'))
        const profile = '/api/profile/'+(await User.findById(a.owner).lean()).userName
        assert.ok(!JSON.stringify(await send(profile,b.website)).includes(candidate.memberId))
        const race = await fetch(getOrigin()+path,{method:'DELETE',headers:{Authorization:'Bearer '+a.website,
            'X-OmniList-Owner':b.owner,'Content-Type':'application/json'},body:JSON.stringify({revision:1})})
        assert.equal(race.status,409)
        await put(a.desktop,candidate,409)
        await put(a.desktop,{revision:1,memberId:'98765'},409)
        await check(a.desktop,{revision:1,memberId:'333333'},409)
        await remove(b.desktop,1,409)
        await remove(a.browser,1,403)
        await restart()
        const Device = require('../models/companionDevice')
        const {generateAccessToken} = require('../security/authenticateUser')
        const issue = async () => {
            const device = await Device.create({owner:a.owner,clientId:'omnilist-desktop',state:'active',sessionVersion:0,expiresAt:new Date(Date.now()+60000)})
            return generateAccessToken({_id:a.owner,sessionVersion:0},{deviceSessionId:device.id})
        }
        const otherDesktop = await issue()
        assert.deepEqual(await read(otherDesktop),linked)
        const confirmed = await check(otherDesktop,{...candidate,revision:1})
        assert.equal(confirmed.linkedAt,linked.linkedAt)
        assert.ok(confirmed.checkedAt >= linked.checkedAt)
        assert.deepEqual(await remove(a.website,1),{...empty,revision:2})
        await check(otherDesktop,{...candidate,revision:1},409)
        await put(otherDesktop,candidate,409)
        assert.deepEqual(await Connection.findById(a.owner).lean().then(row=>Object.keys(row).sort()),['_id','revision'])
        const relinked = await put(otherDesktop,{revision:2,memberId:'4212'})
        assert.equal(relinked.revision,3)
        await remove(a.website,1,409)
        assert.deepEqual(await read(a.website),relinked)
        assert.deepEqual(await remove(a.desktop,3),{...empty,revision:4})
    })
})
