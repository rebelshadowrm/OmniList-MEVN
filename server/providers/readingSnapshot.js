// Optional, local-only fallback. No HTTP, no reader data in the index.
const {titleKey} = require('../utils/readingTitle')
let current

function close() {
    current?.db.close()
    current = undefined
}

function lookup(title) {
    const provider = 'MANGABAKA'
    const file = process.env.OMNILIST_MANGABAKA_INDEX
    const digest = process.env.OMNILIST_MANGABAKA_SHA256
    try {
        if (!file || !/^[a-f0-9]{64}$/.test(digest ?? '')) throw Error('Catalog not configured')
        if (current?.file !== file || current?.digest !== digest) {
            close()
            const {DatabaseSync} = require('node:sqlite')
            const db = new DatabaseSync(file,{readOnly:true})
            current = {file,digest,db}
            const meta = db.prepare('SELECT revision,digest FROM snapshot').get()
            if (meta?.digest !== digest || meta.revision !== 1) throw Error('Wrong catalog version')
            current.query = db.prepare('SELECT id,data FROM names JOIN works ON works.id=names.work WHERE term=?')
        }
        // Some active records are catalog error-reporting placeholders. Their
        // associated names may duplicate a genuine listing in the very same result.
        const records = current.query.all(titleKey(title))
        const candidates = records.flatMap(({id,data})=>{
            const {title,kind,creators,aliases,url} = JSON.parse(data)
            if (/^unknown title\s*\(please report\b/iu.test(title)) return []
            return {provider,externalId:String(id),title,kind,creators,aliases,
                attribution:{name:'MangaBaka',url}}
        })
        const state = candidates.length ? 'candidates' : records.length ? 'incomplete' : 'unmatched'
        return {state,candidates,providers:[{provider,state}]}
    } catch {
        close()
        // A broken or unavailable projection cannot prove absence.
        return {state:'incomplete',candidates:[],providers:[{provider,state:'incomplete'}]}
    }
}
module.exports = {lookup,close}
