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

test('the versioned contract accepts the documented capability, requests and outcomes', () => {
    for (const [name, example] of Object.entries(examples)) {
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
