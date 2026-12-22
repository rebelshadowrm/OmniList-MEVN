// Offline only. Use the public normalized MangaBaka fields, never nested source data.
const {createReadStream,openSync,closeSync,unlinkSync} = require('node:fs')
const {createHash} = require('node:crypto')
const {createZstdDecompress} = require('node:zlib')
const {DatabaseSync} = require('node:sqlite')
const {titleKey,publicText} = require('../utils/readingTitle')
const {pipeline} = require('node:stream/promises')
const formats=new Map([['manga','MANGA'],['manhwa','MANHWA'],['manhua','MANHUA'],['oel','WEBCOMIC']])
function clean(value,limit) {
    try {return publicText(value,limit)} catch {return ''}
}
function edition(row) {
    const kind=formats.get(row.type)
    if (!kind || row.state!=='active' || !Number.isSafeInteger(row.id) || row.id<=0 || row.merged_with) return
    const labels=[...row.tags??[],...row.genres??[]].map(titleKey)
    if (labels.some(label=>['oneshot','one shot'].includes(label))) return
    const title=clean(row.title,500)
    if (!title || !titleKey(title)) return
    let url
    try { url=new URL(row.canonical_url) } catch {return}
    if (url.origin!=='https://mangabaka.org'||url.username||url.password||url.search||url.hash||
        !url.pathname.startsWith('/'+row.type+'/'+row.id+'/')) return
    const aliases=[...new Set([row.native_title,row.romanized_title,...(row.titles??[]).map(t=>t.title)]
        .map(t=>clean(t,500)).filter(t=>t&&t!==title))]
    const creators=['authors','artists'].flatMap(k=>(row[k]??[]).map(v=>clean(v,120)).filter(Boolean)
        .map(name=>({name,role:k==='authors'?'Author':'Artist'})))
    return {title,kind,aliases,creators,url:url.href}
}
async function build(source,file,expected) {
    if (!/^[a-f0-9]{64}$/u.test(expected??'')) throw Error('Expected public snapshot SHA256 is required')
    closeSync(openSync(file,'wx',0o600))
    let db
    try {
        db=new DatabaseSync(file)
        db.exec('PRAGMA journal_mode=OFF; PRAGMA cache_size=-32000; BEGIN; CREATE TABLE works(id INTEGER PRIMARY KEY, data TEXT); CREATE TABLE names(term TEXT, work INTEGER, PRIMARY KEY(term,work)) WITHOUT ROWID; CREATE TABLE snapshot(digest TEXT, revision INTEGER)')
        const insert=db.prepare('INSERT INTO works VALUES (?,?)')
        const alias=db.prepare('INSERT INTO names VALUES (?,?)')
        const sha=createHash('sha256')
        let seen=0, indexed=0
        const line=value=>{
            if(!value.trim())return
            const row=JSON.parse(value)
            seen++
            const work=edition(row)
            if (!work) return
            insert.run(row.id,JSON.stringify(work))
            for (const key of new Set([work.title,...work.aliases].map(titleKey))) if(key)alias.run(key,row.id)
            indexed++
        }
        const sourceStream=createReadStream(source)
        const decompressed=createZstdDecompress()
        decompressed.setEncoding('utf8')
        await pipeline(sourceStream,async function* hash(chunks){
            for await(const chunk of chunks){sha.update(chunk);yield chunk}
        },decompressed,async chunks=>{
            let pending=''
            for await(const chunk of chunks){
                const lines=(pending+chunk).split('\n')
                pending=lines.pop()
                if (pending.length>16000000) throw Error('Excessive catalog record length')
                lines.forEach(line)
            }
            line(pending)
        })
        if(sha.digest('hex')!==expected || !indexed)throw Error('Unverified or empty catalog')
        db.prepare('INSERT INTO snapshot VALUES (?,1)').run(expected)
        db.exec('COMMIT')
        db.close()
        return {seen,indexed,digest:expected}
    } catch(error) {
        db?.close()
        unlinkSync(file)
        throw error
    }
}
module.exports={build,edition}
if(require.main===module)build(...process.argv.slice(2)).then(console.log).catch(error=>{
    console.error(error.message);process.exitCode=1
})
