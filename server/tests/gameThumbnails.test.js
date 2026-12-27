const test=require('node:test')
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const sharp=require('sharp')
const {withSite,api}=require('./fixtures/recoverySite.cjs')
const {Artwork}=require('../models/pageArchive')
const Entity=require('../models/catalogEntity')
const Item=require('../models/mediaListItem')
const Source=require('../models/entitySource')
const {publicImage,prefix}=require('../services/pageArtwork')
const {sourceIdentity}=require('../utils/gameInput')
const {gifPreview}=require('../services/thumbnailImage')
const thumb=api+'/game-thumbnails'
const hash=b=>createHash('sha256').update(b).digest('hex')
const picture=()=>sharp({create:{width:320,height:180,channels:3,background:'#163549'}})

test('oversize GIF previews stop after a complete frame and bound incomplete data',async()=>{
    assert.equal(publicImage('https://preview.f95zone.to/art.webp'),'https://preview.f95zone.to/art.webp')
    assert.equal(publicImage('https://preview.f95zone.to.example.net/art.webp'),undefined)
    const gif=await picture().gif().toBuffer()
    async function* stream() {
        for (const byte of gif.subarray(0,-1)) yield Buffer.from([byte])
        throw Error('read beyond first frame')
    }
    const preview=await gifPreview(stream(),1024*1024)
    assert.equal((await sharp(preview).metadata()).format,'jpeg')
    await assert.rejects(gifPreview([gif],16))
    await assert.rejects(gifPreview([gif.subarray(0,-5)],1024*1024))
})

test('Desktop gets current page art only for its own games and can fill only its own unresolved pages',async()=>{
    await withSite(async({account,send,getOrigin,restart,calls})=>{
        const a=await account('cover-owner'),b=await account('cover-other')
        const create=async(title,user=a)=>{
            const media={kind:'GAME',title,developer:'Ocean Studio',engine:"Ren'Py",
                localKey:'desktop-install:'+hash(title),allowPublicPlaceholder:true}
            const saved=(await send(api+'/imports',user.desktop,{savedWorkRevision:1,existing:'skip',
                rows:[{media,baseRevision:0,patch:{visibility:'public',rating:7,status:'playing'}}]})).results[0].outcome.saved
            return {mediaId:saved.mediaId,trackingId:saved.trackingId}
        }
        const one=await create('Open Garden'),two=await create('Harbor II'),other=await create('Shared Creek',b)
        const read=async(rows,token=a.desktop,code=200)=>(await send(thumb,token,{rows},code)).rows
        for(const [token,status] of [[null,401],[a.website,403],[a.browser,403]]) await read([one],token,status)
        for(const rows of [[],[one,one],Array(17).fill(one),[{...one,known:'wrong'}],[{...one,path:'private-dir'}],
            [{...one,package:'not-a-jpeg'}],[{...one,package:'/9j/AAAA'}]]) await read(rows,a.desktop,400)
        const jpeg=await picture().withExif({IFD0:{Artist:'Private author'}}).jpeg().toBuffer()
        const pkg={...one,package:jpeg.toString('base64')}
        assert.equal((await read([other]))[0].state,'unavailable')
        assert.equal((await read([{...pkg,trackingId:two.trackingId}]))[0].state,'unavailable')
        assert.equal((await read([pkg],b.desktop))[0].state,'unavailable')
        await Entity.updateOne({_id:one.mediaId},{$set:{vndbLookup:{state:'waiting'}}})
        assert.equal((await read([pkg]))[0].state,'pending')
        await Entity.updateOne({_id:one.mediaId},{$set:{vndbLookup:{state:'no-match'}}})
        assert.equal((await read([one]))[0].state,'needs-package')
        const before=await Item.findById(one.trackingId).select('+companion').lean()
        const [made,empty]=await read([pkg,two])
        assert.equal(empty.state,'needs-package')
        assert.equal(made.state,'ready')
        assert.equal(made.source,'package')
        assert.match(made.revision,/^[a-f0-9]{64}$/)
        const meta=await sharp(Buffer.from(made.jpeg,'base64')).metadata()
        assert.equal(meta.format,'jpeg')
        assert.equal(meta.exif,undefined)
        assert.deepEqual(await Item.findById(one.trackingId).select('+companion').lean(),before)
        const original=await Entity.findById(one.mediaId).select('+packageCover').lean()
        assert.equal(original.workState,'details-under-review')
        assert.match(original.packageCover,/^\/api\/catalog\/artwork\//)
        const get=async(path,status)=>{
            const res=await fetch(getOrigin()+path)
            assert.equal(res.status,status)
            return res
        }
        const game=async()=>await (await get('/api/catalog/games/'+one.mediaId,200)).json()
        assert.equal((await game()).coverImage.large,'')
        await get(original.packageCover,404)
        await Entity.updateOne({_id:one.mediaId},{$set:{adult:'non-adult'}})
        assert.equal((await game()).coverImage.large,original.packageCover)
        await get(original.packageCover,200)
        // Editorial text can complete this page before any provider identifies it.
        await Entity.updateOne({_id:one.mediaId},{$set:{workState:'identified','overrides.description':'Hand written'}})
        assert.equal((await game()).workState,'identified')
        assert.equal((await game()).coverImage.large,original.packageCover)
        await get(original.packageCover,200)
        const [same]=await read([{...one,known:made.revision}])
        assert.deepEqual(same,{mediaId:one.mediaId,revision:made.revision,state:'unchanged',source:'package'})
        const incomplete=await Source.create({...sourceIdentity('F95','44411'),entityId:one.mediaId,
            lastSuccessAt:new Date(),metadata:{title:'Incomplete snapshot',threadId:'44412'}})
        assert.equal((await game()).coverImage.large,original.packageCover)
        await get(original.packageCover,200)
        await Source.deleteOne({_id:incomplete._id})
        const bigger=await sharp({create:{width:501,height:150,channels:3,background:'#442121'}}).jpeg().toBuffer()
        await read([{...two,package:bigger.toString('base64')}],a.desktop,400)
        const avif=await picture().avif().toBuffer(),art=prefix+hash(avif)
        await Artwork.create({_id:hash(avif),bytes:avif,mime:'image/avif',storedAt:new Date()})
        const id=sourceIdentity('F95','191239')
        const add=(ref,mediaId,image)=>Source.create({...ref,entityId:mediaId,lastSuccessAt:new Date(),
            metadata:{title:'Archive',developer:'Studio',threadId:ref.externalId,threadUrl:ref.url,image}})
        await add(id,one.mediaId,art)
        await add(sourceIdentity('VNDB','v9993'),two.mediaId,art)
        await Entity.updateMany({_id:{$in:[one.mediaId,two.mediaId]}},{$set:{workState:'identified',adult:'unknown'}})
        const [f95,vn]=await read([{...pkg,known:made.revision},{...two,package:pkg.package}])
        assert.equal(f95.source,'F95')
        assert.equal(vn.source,'VNDB')
        assert.notEqual(f95.revision,made.revision)
        assert.equal((await sharp(Buffer.from(f95.jpeg,'base64')).metadata()).format,'jpeg')
        assert.equal((await game()).coverImage.large,'')
        await get(art,404)
        await get(original.packageCover,404)
        assert.equal(await Artwork.countDocuments(),2)
        await restart(undefined,false,undefined,'blocked')
        const mark=calls.length
        assert.deepEqual(await read([one,two]),[f95,vn])
        assert.equal(calls.length,mark)
        await Entity.updateOne({_id:two.mediaId},{$set:{mergedInto:one.mediaId}})
        assert.equal((await read([two]))[0].state,'unavailable')
        assert.equal((await read([one],b.desktop))[0].state,'unavailable')
    })
})

test('claims, cleanup, both covers and sync require the same archived provider identity',()=>withSite(async({account,send})=>{
    const who=await account('source-owner')
    const ref=sourceIdentity('F95','87301')
    const game=await Entity.create({title:'River View',kind:'GAME',workState:'identified',identityRevision:1,adult:'non-adult'})
    const jpeg=await picture().jpeg().toBuffer(),image=prefix+hash(jpeg)
    await Artwork.create({_id:hash(jpeg),bytes:jpeg,thumbnail:jpeg,mime:'image/jpeg',storedAt:new Date()})
    const metadata={title:game.title,developer:'Grove Studio',threadId:ref.externalId,threadUrl:ref.url,
        image,currentVersion:'1.0',description:'A complete provider summary.'}
    const source=await Source.create({...ref,entityId:game._id,lastSuccessAt:new Date(),metadata})
    const externalRefs=[{provider:'F95',domain:'GAME',externalId:ref.externalId}]
    const enrolled=(await send(api+'/imports',who.desktop,{savedWorkRevision:1,existing:'skip',rows:[
        {baseRevision:0,media:{kind:'GAME',externalRefs},patch:{rating:8,visibility:'public'}}]})).results[0].outcome.saved
    const {mediaId,trackingId}=enrolled
    assert.equal(mediaId,String(game._id))
    const cleanup=async()=>(await send(api+'/game-cleanup-evidence',who.browser,{threads:[ref.externalId]})).rows[0]
    const check=async valid=>{
        const sync=await send(api+'/sync?savedWorkRevision=1&gameLinks=1',who.desktop)
        assert.deepEqual(sync.gameLinks.byMedia[mediaId] ?? [],valid?['F95']:[])
        const {claims}=await send(api+'/tracking/'+trackingId+'/game-source-claims',who.desktop)
        assert.deepEqual(claims,[{...externalRefs[0],verification:valid?'verified':'unverified'}])
        const state=await cleanup()
        assert.equal(state.state,valid?'tracked':'unverified')
        if (valid) {
            assert.equal(state.pageReady,true)
            assert.deepEqual(Object.keys(state.tracking).sort(),['installedVersion','lastPlayedVersion','progress'])
            assert.equal(state.tracking.lastPlayedVersion,null)
        }
        const [row]=(await send(thumb,who.desktop,{rows:[{mediaId,trackingId}]})).rows
        assert.equal(row.state,valid?'ready':'missing')
        assert.equal(row.source,valid?'F95':undefined)
        assert.equal((await send('/api/catalog/games/'+mediaId,null)).coverImage.large,valid?image:'')
    }
    await check(true)
    const change=patch=>Source.updateOne({_id:source._id},{$set:{metadata:{...metadata,...patch}}})
    for (const patch of [{title:'F95 87301'},{title:'Unidentified game 1234'},{threadId:'87302'},
        {threadUrl:sourceIdentity('F95','87302').url}]) {
        await change(patch)
        await check(false)
    }
    await Entity.updateOne({_id:game._id},{$set:{'overrides.description':'An edited summary.'}})
    await change({description:'---'})
    const partial=await cleanup()
    assert.equal(partial.pageReady,false)
    assert.deepEqual(partial.missing,['description'])
    await Entity.updateOne({_id:game._id},{$unset:{'overrides.description':1},$set:{workState:'details-under-review'}})
    assert.equal((await cleanup()).state,'unverified')
    const claims=async()=>(await send(api+'/tracking/'+trackingId+'/game-source-claims',who.desktop)).claims
    assert.equal((await claims())[0].verification,'verified')
    await Entity.updateOne({_id:game._id},{$set:{workState:'identified'}})
    await change({})
    await check(true)

    const other=new Entity()._id
    await Item.updateOne({_id:trackingId},{$set:{mediaIdentityId:other}})
    assert.equal((await claims())[0].verification,'unverified')
    assert.equal((await cleanup()).state,'unverified')
    const reader=await account('conflicting-reader')
    await Item.create({title:game.title,mediaType:'GAME',user:reader.owner,source:'OMNILIST',
        catalogEntityId:other,mediaIdentityId:game._id})
    const checkReader=await send(api+'/game-cleanup-evidence',reader.browser,{threads:[ref.externalId]})
    assert.equal(checkReader.rows[0].state,'unverified')
}))
