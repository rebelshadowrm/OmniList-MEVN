const test = require('node:test')
const assert = require('node:assert/strict')
const https = require('node:https')
const {PassThrough} = require('node:stream')
const {bookDetail} = require('../utils/openLibraryProvider')

test('book details coalesce concurrent requests, retry failed authors and reuse public metadata', async t => {
    let works = 0, authors = 0
    t.mock.method(https, 'get', (url, options, callback) => {
        assert.ok(options.signal instanceof AbortSignal)
        const author = url.includes('/authors/')
        if (author) authors++
        else works++
        const stream = new PassThrough()
        stream.statusCode = author && authors === 1 ? 503 : 200
        callback(stream)
        stream.end(JSON.stringify(author ? {name:'Example'} : {title:'Novel', authors:[{author:{key:'/authors/OL2A'}}]}))
        return stream
    })
    const [first, second] = await Promise.all([bookDetail('OL1W'), bookDetail('OL1W')])
    assert.equal(first.title.english, 'Novel')
    assert.equal(second.staff.edges.length, 0)
    assert.equal((await bookDetail('OL1W')).staff.edges[0].node.name.userPreferred, 'Example')
    await bookDetail('OL1W')
    assert.equal(works, 1)
    assert.equal(authors, 2)
})
