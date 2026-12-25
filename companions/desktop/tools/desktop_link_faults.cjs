// Load only in the disposable loopback site child. An interrupted response
// after a committed import is otherwise very difficult to reproduce reliably.
const assert = require('node:assert/strict')
const {ServerResponse} = require('node:http')
const {existsSync, unlinkSync} = require('node:fs')
const {join} = require('node:path')
assert.equal(process.env.HOST,'127.0.0.1')
assert.match(process.env.MONGODB_URI,/^mongodb:\/\/127\.0\.0\.1:\d+\/omnilist_recovery_disposable/)
const marker = name => join(process.env.OMNILIST_LINK_FIXTURE,name)
const original = ServerResponse.prototype.end
ServerResponse.prototype.end = function (...args) {
    const url=this.req.originalUrl || this.req.url
    if (url === '/api/companion/v1/imports' && this.statusCode === 200 && existsSync(marker('interrupt'))) {
        unlinkSync(marker('interrupt'))
        this.destroy()
        return this
    }
    if (url === '/api/companion/v1/game-cleanup-evidence' && existsSync(marker('unavailable'))) {
        this.statusCode=503
        this.removeHeader('content-length')
        return original.call(this,'{}')
    }
    return original.apply(this,args)
}
