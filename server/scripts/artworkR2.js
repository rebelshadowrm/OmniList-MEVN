// Run --copy first. --prune independently downloads every object again and
// removes only the exact inline bytes compared against that object.
const db=require('../database')
const {Artwork}=require('../models/pageArchive')
const store=require('../services/artworkStore')
const mode=process.argv[2]
async function migrate() {
    if (!store.enabled() || !['--copy','--prune'].includes(mode)) throw Error('Configure R2 and choose --copy or --prune')
    await db.connect()
    const inline={$or:[{bytes:{$exists:true}},{thumbnail:{$exists:true}}]}
    const missing={$or:[{bytes:{$exists:true},objectHash:null},{thumbnail:{$exists:true},previewHash:null}]}
    if (mode==='--prune' && await Artwork.exists(missing)) throw Error('Copy is incomplete')
    let count=0,total=0,last=''
    while (true) {
        const batch=await Artwork.find({...mode==='--copy'?missing:inline,_id:{$gt:last}})
            .select('+bytes +thumbnail').sort('_id').limit(48)
        if (!batch.length) break
        last=batch.at(-1).id
        const updates=[]
        async function processRow() {
            while (batch.length) {
                const row=batch.pop(),filter={_id:row.id},patch={}
                for (const [field,target] of [['bytes','objectHash'],['thumbnail','previewHash']]) {
                    if (!row[field]) continue
                    const bytes=Buffer.from(row[field])
                    if (!bytes.length) throw Error('Empty image')
                    filter[field]=bytes
                    total+=bytes.length
                    if (mode==='--copy') {
                        patch[target]=field==='thumbnail' && row.bytes?.equals(bytes) ? patch.objectHash : await store.write(bytes)
                    } else {
                        filter[target]=row[target]
                        if (!(await store.read(row[target])).equals(bytes)) throw Error('Verification failed')
                        patch[field]=1
                    }
                }
                updates.push({updateOne:{filter,update:mode==='--copy'?{$set:patch}:{$unset:patch}}})
            }
        }
        await Promise.all(Array.from({length:12},processRow))
        const result=await Artwork.collection.bulkWrite(updates)
        if (result.matchedCount!==updates.length) throw Error('Concurrent change, retry from current records')
        count+=updates.length
        if (count%960===0) console.log({mode,count,total})
    }
    console.log({mode,count,total,remaining:await Artwork.countDocuments(inline),missing:await Artwork.countDocuments(missing)})
}
migrate().catch(e=>{console.error(e.name,e.code,e.message.slice(0,140));process.exitCode=1}).finally(()=>db.disconnect())
