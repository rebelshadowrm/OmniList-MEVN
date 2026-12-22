// Loaded only by an isolated child. Nothing here forwards an outbound request.
const https = require('node:https')
const {EventEmitter} = require('node:events')
const mode=process.env.OMNI_PAGE_FIXTURE
const image=path=>'https://s4.anilist.co/'+path+'.png'
const tiny=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')
function detail(url,body) {
    if (url.hostname==='graphql.anilist.co') {
        const {variables:{type,id}}=JSON.parse(body)
        const common={id:mode==='mismatch'?id+1:id,title:{romaji:'Sample '+type,native:'Original name'}}
        const person={id:456,name:{userPreferred:'Writer'},image:{medium:image('staff')}}
        const Media = mode==='partial'?{...common,popularity:4321,description:'',genres:[],staff:{edges:[]}}:{
            ...common,format:type,status:'FINISHED',source:'NOVEL',countryOfOrigin:'JP',description:'Original public synopsis',
            coverImage:{large:image('cover')},bannerImage:image('banner'),genres:['Drama','Mystery'],tags:[{name:'Travel',rank:92}],
            averageScore:87,meanScore:85,favourites:92,episodes:25,chapters:140,volumes:14,duration:24,
            synonyms:['Discovery Alias'],startDate:{year:2024,month:3,day:15},endDate:{year:2025,month:4,day:6},
            externalLinks:[{site:'Example',url:'https://example.test/source'}],studios:{edges:[{node:{id:99,name:'Studio'}}]},
            staff:{edges:[{role:'Author',node:person}]},
            characters:{edges:[{role:'MAIN',node:{id:888,name:{userPreferred:'Character'},image:{medium:image('cast')}},
                voiceActors:[{...person,id:789,languageV2:'Japanese'}]}]},
        }
        return {data:{Media}}
    }
    if (url.hostname==='api.themoviedb.org') {
        const id=Number(url.pathname.split('/').pop())
        return {id,title:'Stored film',name:'Stored series',poster_path:'/poster.png',backdrop_path:'/banner.png',
            overview:'A synthetic screening',vote_average:8.1,release_date:'2025-01-01',first_air_date:'2024-03-01',
            genres:[{name:'Discovery'}],credits:{cast:[{id:91,name:'Actor',character:'Traveller',profile_path:'/actor.png'}],
                crew:[{id:92,name:'Director',job:'Director',profile_path:'/director.png'}]}}
    }
    if (url.hostname==='openlibrary.org') return {key:'/works/OL917W',title:'Archive book',
        description:{value:'A saved book'},covers:[901],subjects:['Stories'],first_publish_date:'2020'}
    throw Error('Unexpected fixture host')
}
https.request=(value,options,callback)=>{
    const req=new EventEmitter(),url=new URL(value)
    let body=''
    req.write=chunk=>{body+=chunk}
    req.end=()=>{
        process.send?.({provider:'page-'+url.hostname})
        if (mode==='blocked') return req.emit('error',Error('Blocked connector'))
        const res=new EventEmitter()
        res.statusCode=200
        callback(res)
        res.emit('data',JSON.stringify(detail(url,body)))
        res.emit('end')
    }
    return req
}
https.get=(value,options,callback)=>{
    const req=https.request(value,options,callback)
    queueMicrotask(()=>req.end())
    return req
}
global.fetch=async(value,options)=>{
    const url=new URL(value)
    process.send?.({provider:'image-or-game-'+url.hostname})
    if (mode==='blocked') throw Error('No external network available')
    if (url.hostname==='127.0.0.1') {
        if (url.pathname==='/fast') return Response.json({'99102':1700000000})
        if (url.pathname==='/full/99102') return Response.json({name:'Archived game',version:'1.5',
            description:'Story of the archived game',tags:['Mystery',11],developer:'Studio',status:2,score:4.7,votes:42,
            last_updated:1700000000,image_url:'https://attachments.f95zone.to/fixture.png'})
    }
    if (mode==='partial' || mode==='no-art') throw Error('Artwork host unavailable')
    if (options.redirect!=='error' || !['s4.anilist.co','covers.openlibrary.org','image.tmdb.org',
        'attachments.f95zone.to'].includes(url.hostname)) throw Error('Unknown artwork host')
    return new Response(tiny,{headers:{'content-type':'image/png'}})
}
