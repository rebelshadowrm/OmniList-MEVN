const sharp = require('sharp')

// Decode a single raster frame. Re-encoding intentionally omits EXIF, embedded
// profiles, filenames and comments. The API never passes a local path to sharp.
function frame(bytes, limitInputPixels) {
    return sharp(bytes,{pages:1,limitInputPixels,failOn:'error',sequentialRead:true})
        .timeout({seconds:3}).rotate().flatten({background:'#181818'})
}

// Stop the HTTP stream at the first image's terminating sub-block. Looking
// for a trailer byte inside compressed data would truncate valid images.
async function gifPreview(stream,limit) {
    const bytes=Buffer.allocUnsafe(limit+1)
    const table=flags=>(flags&128) ? 3*(2<<(flags&7)) : 0
    let size=0,offset=0,section='header'
    for await (const chunk of stream) {
        size+=Buffer.from(chunk.buffer,chunk.byteOffset,chunk.byteLength).copy(bytes,size,0,limit-size)
        while (offset<size) {
            if (section==='header') {
                if (size<13) break
                if (!/^GIF8[79]a/.test(bytes.toString('latin1',0,6))) throw Error('Invalid GIF')
                offset=13+table(bytes[10])
                section='block'
            } else if (section==='block') {
                if (bytes[offset]===0x21) {
                    offset+=2
                    section='extension'
                } else if (bytes[offset]===0x2c) {
                    if (size<offset+11) break
                    offset+=11+table(bytes[offset+9])
                    section='image'
                } else throw Error('Invalid GIF block')
            } else {
                const count=bytes[offset]
                offset+=1+count
                if (count) continue
                if (section==='image') {
                    bytes[offset]=0x3b
                    return frame(bytes.subarray(0,offset+1),16_777_216)
                        .resize(960,600,{fit:'inside',withoutEnlargement:true}).jpeg({quality:84}).toBuffer()
                }
                section='block'
            }
        }
        if (size===limit) break
    }
    throw Error('Incomplete or oversized GIF frame')
}

async function thumbnail(bytes,fromPackage=false) {
    const limit=fromPackage ? 480*300 : 16_777_216
    if (fromPackage) {
        const {format,width,height,pages}=await frame(bytes,limit).metadata()
        if (format!=='jpeg' || (pages??1)!==1 || width>480 || height>300 ||
            width<60 || height<60 || width>height*4 || height>width*4) throw Error('Invalid cover dimensions')
    }
    for (const [width,height,quality] of [[480,300,83],[360,225,75]]) {
        const result=await frame(bytes,limit).resize(width,height,{fit:'inside',withoutEnlargement:true})
            .jpeg({quality}).toBuffer()
        if (result.length<=64*1024) return result
    }
    throw Error('Preview too large')
}
module.exports={gifPreview,thumbnail}
