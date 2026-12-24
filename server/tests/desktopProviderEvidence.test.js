const {test} = require('node:test')
const assert = require('node:assert/strict')
const {withSite,api} = require('./fixtures/recoverySite.cjs')
const {rememberGameEvidence} = require('../services/gameCatalog')
const {sourceIdentity} = require('../utils/gameInput')
const mongoose = require('mongoose')

test('Desktop reuses fresh provider identities in batches without asserting a catalog or tracking match',()=>withSite(async ({account,restart,send})=>{
    const a=await account('cache-check')
    const rows=token=>send(api+'/game-cleanup-evidence',token,{threads:['8101','8102','8103','8104']}).then(reply=>reply.rows)
    const missing=['8101','8102','8103','8104'].map(thread=>({thread,state:'missing'}))
    const entry=externalId=>({externalId,metadata:{title:'Amber Lake',developer:'Studio One',
        description:'Should not leave the provider cache',threadId:externalId,threadUrl:sourceIdentity('F95',externalId).url}})
    await rememberGameEvidence('F95',[entry('8101'),entry('8102'),{...entry('8103'),metadata:entry('8102').metadata}])
    await mongoose.connection.collection('gameSearchCache').updateOne({_id:'verified:F95:8102'},{$set:{expiresAt:new Date(Date.now()+25_000)}})
    assert.deepEqual(await rows(a.desktop),missing)
    await restart(undefined,false,'http://127.0.0.1:1')
    assert.deepEqual(await rows(a.browser),missing)
    const copy=structuredClone(missing)
    copy[0].cachedProvider={externalId:'8101',title:'Amber Lake',developer:'Studio One'}
    assert.deepEqual(await rows(a.desktop),copy)
    assert.deepEqual(await rows(a.browser),missing)
}))
