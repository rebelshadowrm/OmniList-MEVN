const {createHash} = require('node:crypto')
const {AwsClient} = require('aws4fetch')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const enabled = () => Boolean(process.env.OMNILIST_R2_BUCKET)
let client
async function object(path,body) {
    const {OMNILIST_R2_ACCOUNT:account,OMNILIST_R2_BUCKET:bucket,
        OMNILIST_R2_ID:accessKeyId,OMNILIST_R2_SECRET:secretAccessKey}=process.env
    if (!/^[a-f0-9]{32}$/.test(account) || bucket!=='omnilist-artwork' || !accessKeyId || !secretAccessKey)
        throw Error('OmniList artwork storage unavailable')
    client ??= new AwsClient({accessKeyId,secretAccessKey,region:'auto',service:'s3',retries:1})
    const response=await client.fetch('https://'+account+'.r2.cloudflarestorage.com/'+bucket+'/'+path,{
        method:body?'PUT':'GET',body,signal:AbortSignal.timeout(9000)})
    if (!body && response.status===404) return null
    if (!response.ok) throw Error('Artwork storage HTTP '+response.status)
    if (!body) return Buffer.from(await response.arrayBuffer())
}
async function read(digest) {
    if (!/^[a-f0-9]{64}$/.test(digest)) throw Error('Invalid artwork digest')
    const bytes=await object('art/'+digest)
    if (!bytes || hash(bytes)!==digest) throw Error('Artwork verification failed')
    return bytes
}
async function write(bytes) {
    const digest=hash(bytes)
    await object('art/'+digest,bytes)
    await read(digest)
    return digest
}
async function prepare(record) {
    if (!enabled()) return record
    const {bytes,thumbnail,...metadata}=record
    metadata.objectHash=await write(bytes)
    if (thumbnail) metadata.previewHash=thumbnail.equals(bytes)?metadata.objectHash:await write(thumbnail)
    return metadata
}
async function original(row) {
    return row.bytes?.length ? Buffer.from(row.bytes) : read(row.objectHash)
}
const sizes=['160','360','720','1440']
const pending=new Map()
async function resize(row,width) {
    const path='ipx/v1/'+(row.objectHash||row.storedHash||row.id)+'/'+width+'.webp'
    const cached=enabled() && await object(path).catch(()=>null)
    if (cached?.length) return cached
    const bytes=await original(row)
    const {createIPX}=await import('ipx')
    const ipx=createIPX({storage:{getMeta:()=>({}),getData:()=>bytes},
        allowedInputFormats:['jpeg','png','webp','avif','gif'],maxOutputDimension:4096,
        sharpOptions:{limitInputPixels:24000000}})
    const {data}=await ipx('image',{width,format:'webp',quality:'82',enlarge:'1'}).process()
    if (enabled()) await object(path,data).catch(()=>{})
    return data
}
async function display(row,width) {
    if (sizes.includes(width) && row.mime!=='image/gif') {
        const key=row.id+'/'+width
        if (!pending.has(key) && pending.size<6)
            pending.set(key,resize(row,width).finally(()=>pending.delete(key)))
        const bytes=await pending.get(key)?.catch(()=>null)
        if (bytes) return {bytes,mime:'image/webp'}
    }
    return {bytes:await original(row),mime:row.mime}
}
module.exports={enabled,prepare,original,display,write,read,hash}
