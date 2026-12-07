// Preload only for the disposable Companion runtime and worker tests.
const originalFetch = global.fetch
const allowed = process.env.F95_INDEXER_URL
if (process.send) {
    const {Server} = require('node:http')
    const listen = Server.prototype.listen
    Server.prototype.listen = function (...args) {
        this.once('listening', () => process.send({port:this.address().port}))
        return listen.apply(this, args)
    }
}

global.fetch = (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.origin !== allowed || url.hostname !== '127.0.0.1' || url.protocol !== 'http:') {
        throw new Error('External HTTP is blocked in the Companion fixture.')
    }
    return originalFetch(input, {...options,redirect:'error'})
}
