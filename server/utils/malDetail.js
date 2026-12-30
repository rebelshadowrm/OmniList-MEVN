const {canonicalEntityRef} = require('./entityRef')

// Only fetch a public title with an already-bound MAL ID. Never use a title
// search, follow a supplied URL or copy user reviews into the archive.
function plain(value = '') {
    const entities = {amp:'&',quot:'"',apos:"'",nbsp:' '}
    return value.replace(/<[^>]*>/g,' ').replace(/&(amp|quot|apos|nbsp|#\d{1,6});/g,(_,x)=>
        entities[x] ?? String.fromCodePoint(Number(x.slice(1)))).replace(/[<>]/g,'').replace(/\s+/g,' ').trim()
}

function parse(domain,id,html) {
    const url = 'https://myanimelist.net/'+domain.toLowerCase()+'/'+id
    const meta = Object.fromEntries([...html.matchAll(/<meta property="og:([a-z]+)" content="([^"]*)"/g)]
        .map(([,name,value])=>[name,plain(value)]))
    if (!(meta.url===url || meta.url?.startsWith(url+'/')) || !meta.title) throw Error('Unconfirmed MAL page')
    const anime = domain==='ANIME'
    const field = name=>plain(html.split('>'+name+':</span>')[1]?.split('</div>')[0])
    const count = Number(field(anime?'Episodes':'Chapters'))
    const genres = [...new Set([...html.matchAll(/<span itemprop="genre"[^>]*>([^<]+)<\/span>/g)]
        .map(m=>plain(m[1])).filter(Boolean))]
    const score = Number(html.match(/itemprop="ratingValue"[^>]*>([\d.]+)</)?.[1])
    const image = /^https:\/\/cdn\.myanimelist\.net\/images\/(?:anime|manga)\/\d+\/\d+\.(?:jpg|webp|png)$/.test(meta.image) ? meta.image : ''
    const description = /^No synopsis|^Looking for information/i.test(meta.description) ? '' : meta.description
    const rating = field('Rating')
    const status = field('Status')
    return {id,source:'MAL',mediaType:domain,entityRef:canonicalEntityRef({provider:'MAL',domain,externalId:id}),
        title:{english:field('English')||meta.title,romaji:meta.title,userPreferred:meta.title,native:field('Japanese')},
        description,coverImage:{large:image},genres,format:field('Type')||domain,
        requiresAgeGate:genres.includes('Hentai') || /^R[x+]/i.test(rating),
        externalLinks:[{site:'MyAnimeList',url}],progressUnit:anime?'episodes':'chapters',
        ...(Number.isSafeInteger(count)&&count>0&&{progressTotal:count,...(!anime&&{chapters:count})}),
        ...(score>0&&score<=10&&{averageScore:Math.round(score*10)}),
        ...(status&&{status:/^Finished/.test(status)?'FINISHED':status})}
}

async function lookup(domain,id) {
    if (!['ANIME','MANGA'].includes(domain) || !/^[1-9]\d{0,9}$/.test(id)) throw Error('Invalid MAL record')
    const res = await fetch('https://myanimelist.net/'+domain.toLowerCase()+'/'+id,
        {redirect:'error',signal:AbortSignal.timeout(10000),headers:{Accept:'text/html'}})
    if (!res.ok || !res.headers.get('content-type')?.startsWith('text/html')) {
        await res.body?.cancel()
        throw Object.assign(Error('MAL page unavailable'),{status:res.status})
    }
    const chunks=[]
    let size=0
    for await (const chunk of res.body) {
        if ((size+=chunk.length)>3000000) throw Error('MAL page too large')
        chunks.push(chunk)
    }
    return parse(domain,id,Buffer.concat(chunks).toString('utf8'))
}
module.exports = {lookup,parse}
