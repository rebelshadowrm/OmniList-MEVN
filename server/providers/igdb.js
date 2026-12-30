const {GameError,sourceIdentity} = require('../utils/gameInput')
const {requestJson} = require('./http')
const {budgeted} = require('./budget')

const fields = ['name','slug','summary','cover.image_id','genres.name','platforms.name','first_release_date',
    'involved_companies.developer','involved_companies.company.name','alternative_names.name','websites.url',
    'age_ratings.organization.name','age_ratings.rating_category.rating','total_rating','total_rating_count','game_type']
const pageSize=20
const visualNovel=34
const gameTypes=[0,8,9] // base game, remake, remaster
const clean=(s,n=150)=>typeof s==='string' ? s.trim().slice(0,n) : ''
const list=rows=>Array.isArray(rows) ? rows : []
const names=rows=>[...new Set(list(rows).map(row=>clean(row?.name)).filter(Boolean))]
const invalid=()=>new GameError('Unexpected IGDB response',502,'schema_mismatch')
const missing=()=>new GameError('No matching IGDB game for this filter',404,'not_found')
const enabled=()=>!!(process.env.IGDB_CLIENT_ID && process.env.IGDB_CLIENT_SECRET)

// Unknown ratings stay behind the same explicit content switch as unrated saved games.
function generalRelease(ratings) {
    let known=false
    for(const row of list(ratings)){
        const org=clean(row?.organization?.name).toUpperCase()
        const rating=clean(row?.rating_category?.rating).toUpperCase()
        if(org==='ESRB' || org==='PEGI'){
            if(!(org==='ESRB' ? ['EC','E','E10+','T'] : ['3','7','12','16']).includes(rating))return false
            known=true
        } else if(/^(?:18\+?|AO|Z|R18\+?|X18\+?)$/.test(rating))return false
    }
    return known
}

function normalize(game){
    const genres=names(game?.genres)
    if(!Number.isSafeInteger(game?.id) || game.id<1 || game.id>4294967295 ||
        !gameTypes.includes(game.game_type) || !genres.length ||
        game.genres.some(g=>g?.id===visualNovel || /^visual novel$/i.test(g?.name)) ||
        !clean(game.name) || !/^[a-z0-9][a-z0-9-]{0,239}$/.test(game.slug ?? ''))return null
    const id=String(game.id)
    const image=game.cover?.image_id
    const released=game.first_release_date
    const apps=new Set(list(game.websites).map(w=>clean(w?.url,500)
        .match(/^https:\/\/store\.steampowered\.com\/app\/([1-9]\d{0,9})(?:\/|$)/)?.[1]).filter(Boolean))
    return {...sourceIdentity('IGDB',id),allAges:generalRelease(game.age_ratings),schemaVersion:1,fetchedVia:'igdb',
        metadata:{title:clean(game.name,500),description:clean(game.summary,4000),genres,platforms:names(game.platforms),
            aliases:names(game.alternative_names).slice(0,30),slug:game.slug,
            developer:clean(list(game.involved_companies).find(c=>c?.developer===true)?.company?.name,160),
            image:typeof image==='string' && /^[a-zA-Z0-9_]{1,60}$/.test(image)
                ? 'https://images.igdb.com/igdb/image/upload/t_cover_big/'+image+'.jpg' : '',
            ...(apps.size===1 && {steamAppId:[...apps][0]}),
            ...(Number.isInteger(released) && Math.abs(released)<4294967296 &&
                {releaseDate:new Date(released*1000).toISOString().slice(0,10)}),
            ...(Number.isFinite(game.total_rating) && game.total_rating>=0 && game.total_rating<=100 &&
                Number.isSafeInteger(game.total_rating_count) && game.total_rating_count>0 &&
                {rating:{average:Math.round(game.total_rating*10)/10,scale:100,count:game.total_rating_count}})}}
}

function createIgdbProvider(request,limit,env=process.env){
    let auth,refresh
    const cache=new Map(),pending=new Map()
    async function token(){
        if(!env.IGDB_CLIENT_ID || !env.IGDB_CLIENT_SECRET)
            throw new GameError('IGDB is not configured',503,'provider_disabled')
        if(auth?.until>Date.now())return auth.token
        if(!refresh)refresh=(async()=>{
            const data=await request('https://id.twitch.tv/oauth2/token',{method:'POST',
                headers:{'Content-Type':'application/x-www-form-urlencoded'},
                body:new URLSearchParams({client_id:env.IGDB_CLIENT_ID,client_secret:env.IGDB_CLIENT_SECRET,grant_type:'client_credentials'})})
            if(!clean(data?.access_token) || !Number.isFinite(data.expires_in))throw invalid()
            auth={token:data.access_token,until:Date.now()+(data.expires_in-60)*1000}
            return auth.token
        })().finally(()=>{refresh=null})
        return refresh
    }
    async function query(body){
        const hit=cache.get(body)
        if(hit?.until>Date.now())return hit.value
        if(!pending.has(body))pending.set(body,limit('IGDB',async()=>{
            for(let attempt=0;attempt<2;attempt++){
                const bearer=await token()
                try{
                    const rows=await request('https://api.igdb.com/v4/games',{method:'POST',body,
                        headers:{'Client-ID':env.IGDB_CLIENT_ID,Authorization:'Bearer '+bearer,'Content-Type':'text/plain'}})
                    if(!Array.isArray(rows))throw invalid()
                    const value={rows:rows.slice(0,pageSize).map(normalize).filter(Boolean),more:rows.length>pageSize}
                    remember(body,value)
                    return value
                }catch(error){
                    if(error.status!==401 || attempt)throw error
                    if(auth?.token===bearer)auth=null
                }
            }
        }).finally(()=>pending.delete(body)))
        return pending.get(body)
    }
    function remember(key,value){
        if(cache.size>=500)cache.delete(cache.keys().next().value)
        cache.set(key,{value,until:Date.now()+600000})
    }
    const base='fields '+fields.join(',')+'; '
    const where='game_type = ('+gameTypes.join(',')+') & genres != null & genres != ('+visualNovel+')'
    async function detail(externalId,{allAges=false}={}){
        sourceIdentity('IGDB',externalId)
        const {rows}=await query(base+'where '+where+' & id = '+externalId+'; limit 1;')
        const row=rows.find(r=>r.externalId===externalId)
        if(!row || allAges && !row.allAges)throw missing()
        return row
    }
    async function browse({search='',page=1,includeAdult=false,genre=[],exclude=[],sort}={}){
        const term=clean(search,200).replace(/["\\;\p{Cc}]/gu,' ').trim()
        if(search && !term)return {results:[],genres:[],more:false}
        const offset=Number.isInteger(page)&&page>0&&page<=1000 ? (page-1)*pageSize : 0
        // IGDB category IDs for ESRB EC/E/E10+/T and PEGI 3/7/12/16.
        // Filter before paging too, otherwise a page can be entirely unrated.
        let filters=where+(includeAdult?'':' & age_ratings.rating_category = (2,3,4,5,8,9,10,11)')
        // Only literal names enter the query. Enforce include/exclude locally as well.
        for(const name of [...genre,...exclude]){
            if(!/^[\p{L}\p{N} /(),.&'-]{1,100}$/u.test(name))return {results:[],genres:[],more:false}
            filters+=' & genres.name '+(genre.includes(name)?'~':'!=')+' "'+name+'"'
        }
        if(sort==='score' && !term)filters+=' & total_rating_count > 0 & total_rating != null'
        const order=sort==='title'?'name asc':sort==='score'?'total_rating desc':'first_release_date desc'
        const body=base+(term?'search "'+term+'"; ':'')+'where '+filters+
            (term?'':' & first_release_date != null & first_release_date <= '+Math.floor(Date.now()/86400000)*86400)+
            '; '+(term?'':'sort '+order+'; ')+'limit '+(pageSize+1)+'; offset '+offset+';'
        const {rows,more}=await query(body)
        const visible=rows.filter(r=>includeAdult || r.allAges)
        const results=visible.filter(r=>{
            const keys=r.metadata.genres.map(g=>g.toLowerCase())
            return genre.every(g=>keys.includes(g)) && !exclude.some(g=>keys.includes(g))
        })
        if(term){
            const exact=r=>Number(r.metadata.title.toLowerCase()===term.toLowerCase())
            results.sort((a,b)=>exact(b)-exact(a))
        }
        for(const row of results)remember(base+'where '+where+' & id = '+row.externalId+'; limit 1;',{rows:[row]})
        return {results,more,genres:[...new Set(visible.flatMap(r=>r.metadata.genres))].sort()}
    }
    return {detail,browse}
}
function publicUrl(row){
    if(row.source!=='IGDB')return row.url
    return /^[a-z0-9][a-z0-9-]{0,239}$/.test(row.metadata?.slug ?? '') ?
        'https://www.igdb.com/games/'+row.metadata.slug : undefined
}
module.exports={publicUrl,enabled,createIgdbProvider,...createIgdbProvider(requestJson,budgeted)}
