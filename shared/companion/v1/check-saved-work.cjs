const assert = require('node:assert/strict')
const test = require('node:test')
const Ajv = require('ajv/dist/2020').default
const addFormats = require('ajv-formats').default
const contract = require('./saved-work.schema.json')
const examples = require('./fixtures/saved-work-v1.synthetic.json')

const ajv = addFormats(new Ajv({strictRequired:false}))
ajv.addSchema(contract, 'saved-work')
const validator = name => ajv.getSchema('saved-work#/$defs/' + name)
const clone = name => structuredClone(examples[name])

test('OpenAPI references the deployed saved-work definitions for readback and interests',()=>{
    const {paths}=require('./openapi.json')
    for (const [path,method,request,response] of [
        ['reading-inventory/readback','post','readingReadbackRequest','ownerReadingReadback'],
        ['game-interests','get',null,'ownerGameInterests'],
        ['game-interests','post','gameInterestRequest','ownerGameInterests'],
        ['reading-links','get',null,'privateReadingPage'],
        ['reading-links','post','privateReadingRequest','privateReadingReceipt'],
    ]) {
        const operation=paths['/companion/v1/'+path][method]
        const check=(message,name)=>{
            assert.equal(message.content['application/json'].schema.$ref,'./saved-work.schema.json#/$defs/'+name)
            assert.equal(typeof validator(name),'function')
        }
        if (request) check(operation.requestBody,request)
        check(operation.responses[200],response)
    }
})

test('readback requires owner evidence or an explicit missing result',()=>{
    const {trackingId,sourceKey}=examples.linked.saved
    const identity={trackingId,sourceKey}
    const request=validator('readingReadbackRequest')
    assert.ok(request({items:[identity]}))
    assert.equal(request({items:[identity,identity]}),false)
    const validate=validator('ownerReadingReadback')
    const row={...identity,missing:true}
    const data={ownerId:'7'.repeat(24),items:[row]}
    assert.ok(validate(data))
    row.binding=examples.linked.saved
    assert.equal(validate(data),false)
    delete row.missing
    assert.equal(validate(data),false)
    row.observations=[{eventKey:'8'.repeat(64),...examples.readingBatch.captures[0].source.observations[0]}]
    row.rows=[{sourceKey,sourceRevision:1,resolution:'identified',origin:'https://example.test',observations:[]}]
    assert.ok(validate(data),ajv.errorsText(validate.errors))
    delete data.ownerId
    assert.equal(validate(data),false)
})

test('explicit interests can be private without any claim of provider verification',()=>{
    const ownerId='8'.repeat(24),date='2026-12-12T12:00:00.000Z'
    const source={provider:'F95',externalId:'99101'}
    const record={id:'88171111-a111-4bbb-a111-000000000000',title:'Synthetic',sources:[source],aliases:[],discoveredAt:date}
    const content={format:'omnilist.game-discovery',version:1,exportedAt:date,records:[record]}
    const request=validator('gameInterestRequest')
    assert.ok(request({content,confirmed:true}))
    const details={title:record.title,description:'Private entry',tags:['strategy'],links:['https://f95zone.to/threads/99101/'],aliases:[]}
    assert.ok(request({content,confirmed:true,details:[{externalId:'99101',...details}]}))
    assert.equal(request({content,confirmed:true,details:[{externalId:'99101',path:'local'}]}),false)
    assert.equal(request({content}),false)
    record.url='https://example.test'
    assert.equal(request({content,confirmed:true}),false)
    const row={id:'6'.repeat(24),...source,title:'Synthetic',state:'watchlist',revision:0,conflict:false,
        verified:false,mediaId:null,trackingId:null}
    const validate=validator('ownerGameInterests')
    const page={ownerId,next:null,rows:[row]}
    assert.ok(validate(page))
    Object.assign(row,{details,returnUrl:details.links[0],hasUpdate:null,freshness:'unknown',trackedOnly:false})
    assert.ok(validate(page),ajv.errorsText(validate.errors))
    assert.equal(validate({...page,rows:[{...row,privateTracking:true,tracking:{status:'playing'}}]}),false)
    assert.ok(validate({...page,rows:[{...row,conflict:true,privateTracking:true,tracking:{status:'playing',rating:6}}]}))
    row.trackingId='7'.repeat(24)
    assert.equal(validate(page),false)
    row.verified=true
    row.mediaId='9'.repeat(24)
    assert.ok(validate(page))
    row.conflict=true
    assert.equal(validate(page),false)
})

test('private reading has a separate capability, required owner readback and optional actual activity',()=>{
    const caps=clone('capabilities')
    caps.gameInterests.privateDetails=true
    caps.privateReading={revision:1}
    assert.ok(validator('capabilities')(caps))
    const request=validator('privateReadingRequest')
    const link={title:'Private chapter',url:'https://reader.example.test/story/201#p1',chapter:'201',tags:['wuxia']}
    assert.ok(request(link))
    assert.equal(request({...link,token:'no'}),false)
    assert.equal(request({...link,url:'file:///chapter'}),false)
    const row={id:'9'.repeat(24),...link,revision:1,capturedAt:'2026-11-11T01:02:03.000Z'}
    const ownerId='7'.repeat(24)
    assert.ok(validator('privateReadingReceipt')({ownerId,row}))
    assert.ok(validator('privateReadingPage')({ownerId,rows:[row],next:null}))
    assert.equal(validator('privateReadingPage')({rows:[row],next:null}),false)
})

test('the versioned contract accepts the documented capability, requests and outcomes', () => {
    for (const [name, example] of Object.entries(examples)) {
        if (name === 'accountSave') {
            assert.ok(validator('readingBatch')(example.readingBatch))
            assert.ok(validator('gameImport')(example.gameImport))
            const wide = {...clone('review'), ...example.expected.provider}
            wide.choices = Array.from({length:6}, (_,i) => ({...wide.choices[0], choiceId:'choice-' + i}))
            assert.ok(validator('outcome')(wide))
            continue
        }
        const definition = ['capabilities','readingBatch','readingProgressRequest','reviewCommand','gameImport',
            'gameEnrollmentReceipt','ownerTrackingSync','ownerHistory','ownerGameSourceClaims','gameLookupProvider',
            'gameRefreshRequest','gameRefreshReceipt'].includes(name) ? name :
            name === 'approvedCaughtUpEdit' ? 'gameImport' : 'outcome'
        const validate = validator(definition)
        assert.ok(validate(example), name + ': ' + ajv.errorsText(validate.errors))
    }
})

test('a stage-only event cannot attest a durable save or a compatible observation', () => {
    const linked = clone('linked')
    delete linked.saved
    assert.equal(validator('outcome')(linked), false)
    const batch = clone('readingBatch')
    batch.captures[0].source.observations[0].resumeChapter = 0
    assert.equal(validator('readingBatch')(batch), false)
    batch.captures[0].source.observations[0].resumeChapter = null
    assert.ok(validator('readingBatch')(batch))
    assert.equal(batch.captures[0].aliases.length, 5)
})

test('larger review sets and provider failures cannot present themselves as a confirmed answer', () => {
    const review = clone('largerReview')
    review.choicesComplete = true
    assert.equal(validator('outcome')(review), false)
    const failure = clone('deferred')
    failure.state = 'linked'
    assert.equal(validator('outcome')(failure), false)
})

test('game refresh accepts bounded canonical IDs and requires an actual snapshot for success', () => {
    const request = clone('gameRefreshRequest')
    const validateRequest = validator('gameRefreshRequest')
    assert.equal(validateRequest({...request,sourceUrl:'https://example.test/game'}),false)
    assert.equal(validateRequest({gameIds:[request.gameIds[0],request.gameIds[0]]}),false)
    assert.equal(validateRequest({gameIds:Array.from({length:21},(_,i) => String(i).padStart(24,'0'))}),false)
    const receipt = clone('gameRefreshReceipt')
    const source = receipt.rows[0].sources[0]
    const validateReceipt = validator('gameRefreshReceipt')
    delete source.retryAt
    assert.equal(validateReceipt(receipt),false)
    source.state = 'refreshed'
    source.terminal = true
    source.finishedAt = '2026-01-01T12:02:00.000Z'
    delete source.errorCode
    receipt.state = 'complete'
    assert.ok(validateReceipt(receipt))
    source.lastGood = null
    assert.equal(validateReceipt(receipt),false)
})
