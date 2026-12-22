import {personalGrade} from './pilotFilters'

export const defaults = () => ({
  query:'',include:'',exclude:'',collection:'active',installed:'any',play:'any',rating:'any',update:'any',
  min:'',max:'',after:'',before:'',sort:'title',
})
const fold = value => String(value ?? '').normalize('NFKC').trim().toLocaleLowerCase()
export const words = value => [...new Set(value.split(',').map(v=>v.trim()).filter(Boolean))]
const day = value => value && new Date(value).toISOString().slice(0,10)
const statusNames = {planning:'Plan to Play',playing:'Playing',paused:'Paused','on-hold':'On hold',
  completed:'Completed',dropped:'Dropped',repeating:'Replaying','caught-up':'Caught up'}
export function facts(row) {
  const {tracking,details}=row
  const tags=details.tags ?? []
  const rating=Number.isFinite(tracking?.rating)?tracking.rating:null
  const planned=tracking?.status==='planning'||!tracking&&row.state==='watchlist'
  const played=Boolean(tracking?.lastPlayedAt||tracking?.lastPlayedVersion||tracking?.progress>0||
    ['playing','completed','repeating','caught-up'].includes(tracking?.status))
  const unstarted=!played&&!row.saveOnly&&planned
  const missing=[!details.description&&'description',!details.developer&&'developer',!tags.length&&'tags',
    !details.version&&!row.latestVersion&&'version'].filter(Boolean)
  const grade=personalGrade({library:{rating}})
  const installed=row.installation==='installed'?'yes':row.installation==='not_installed'?'no':'unknown'
  const update=row.conflict||row.hasUpdate==null?'unknown':row.hasUpdate?'yes':'no'
  const status=statusNames[tracking?.status]??(row.state==='ignored'?'Removed':planned?'Plan to Play':'In review')
  const release=row.checkedAt?row.latestVersion:undefined
  return {row,title:row.title,tags,grade,rating,planned,installed,status,update,missing,played,unstarted,release,
    lastPlayed:day(tracking?.lastPlayedAt),
    text:fold([row.title,row.provider,row.externalId,row.id,row.mediaId,row.returnUrl,...(details.links??[]),
      ...tags,...(details.aliases??[]),details.description,details.developer,details.version,row.latestVersion,
      row.installedVersion,tracking?.lastPlayedVersion].join(' '))}
}
export function filterGames(games,filter) {
  const include=words(filter.include).map(fold),exclude=words(filter.exclude).map(fold),q=fold(filter.query)
  const matches=games.filter(game=>{
    const {row,rating,grade,lastPlayed,installed,update}=game
    if(!game.text.includes(q))return false
    const tags=game.tags.map(fold)
    if(include.some(t=>!tags.includes(t))||exclude.some(t=>tags.includes(t)))return false
    const removed=row.state==='ignored'&&!row.tracking
    if(filter.collection!=='all'&&filter.collection!=='removed'&&removed)return false
    switch(filter.collection) {
      case 'planned': if(!game.planned||row.state==='ignored')return false;break
      case 'removed': if(row.state!=='ignored')return false;break
      case 'tracked': if(!row.tracking)return false;break
      case 'unlinked': if(row.tracking||installed!=='yes')return false;break
      case 'missing': if(!game.missing.length)return false;break
      case 'deferred': if(row.review!=='deferred')return false;break
      case 'conflict': if(!row.conflict)return false;break
    }
    if(filter.play==='played'&&!game.played||filter.play==='unstarted'&&!game.unstarted||
        filter.play==='unknown'&&(game.played||game.unstarted))return false
    if(filter.installed!=='any'&&installed!==filter.installed||filter.update!=='any'&&update!==filter.update)return false
    if(filter.rating==='unrated'?rating!==null:filter.rating!=='any'&&grade!==filter.rating)return false
    if(filter.min!==''&&(rating===null||rating<Number(filter.min))||
        filter.max!==''&&(rating===null||rating>Number(filter.max)))return false
    if(filter.after&&(!lastPlayed||lastPlayed<filter.after)||filter.before&&(!lastPlayed||lastPlayed>filter.before))return false
    return true
  })
  const sortDate=(a,b,descending)=>!a&&!b?0:!a?1:!b?-1:(Date.parse(a)-Date.parse(b))*(descending?-1:1)
  return matches.sort((a,b)=>{
    const one=a.row,two=b.row
    let delta=0
    switch(filter.sort){
      case 'thread': return Number(one.externalId)-Number(two.externalId)
      case 'rating': delta=(b.rating??-1)-(a.rating??-1);break
      case 'captured':delta=sortDate(one.details.capturedAt,two.details.capturedAt,true);break
      case 'recent':case 'oldest':delta=sortDate(one.tracking?.lastPlayedAt,two.tracking?.lastPlayedAt,filter.sort==='recent');break
    }
    return delta||a.title.localeCompare(b.title,undefined,{numeric:true,sensitivity:'base'})||Number(one.externalId)-Number(two.externalId)
  })
}
export function threadId(value){
  const text=value.trim()
  if(/^[1-9]\d{0,14}$/.test(text))return text
  let url
  try{url=new URL(text)}catch{return null}
  if(!/^https?:$/.test(url.protocol)||url.username||url.password||url.port||/[\s\\]/u.test(text)||
    !/^(?:www\.)?f95zone\.(?:to|ninja|com)$/i.test(url.hostname))return null
  return /^\/threads\/(?:[^/]+\.)?([1-9]\d{0,14})(?:\/(?:page-\d+|post-\d+|unread|latest|jump-to-new))?\/?$/i.exec(url.pathname)?.[1]??null
}

// Allow only the Desktop interchange fields, even before previewing the file.
// Private local paths and package details never enter the outgoing request.
export function previewEvidence(doc,rows) {
  const check=value=>{if(!value)throw Error('Use a path-free OmniList game evidence v1 file from Desktop.')}
  const shape=(item,keys)=>check(item&&typeof item==='object'&&!Array.isArray(item)&&Object.keys(item).every(k=>keys.includes(k)))
  const labels=(item,keys)=>{for(const k of keys)if(k in item)check(typeof item[k]==='string'&&item[k].trim()&&item[k].length<=80&&
    !/[\\/]|\w+:|\b(?:cookie|token|secret|password)\s*=/i.test(item[k]))}
  const date=value=>{
    check(typeof value==='string'&&Number.isFinite(Date.parse(value)))
    const iso=new Date(value).toISOString()
    check(iso===value||iso.replace(/\.000Z$/,'Z')===value)
    return iso
  }
  const bool=v=>check(typeof v==='boolean')
  shape(doc,['format','version','capturedAt','records'])
  check(doc.format==='omnilist.game-evidence'&&doc.version===1&&Array.isArray(doc.records)&&doc.records.length&&doc.records.length<=5000)
  const capturedAt=date(doc.capturedAt)
  check(Date.parse(capturedAt)<=Date.now()+300000)
  const seen=new Set(),known=new Map(rows.map(r=>[r.externalId,r]))
  return doc.records.map(record=>{
    shape(record,['source','desktop','catalog'])
    const {source,desktop,catalog}=record
    shape(source,['provider','externalId'])
    const id=source.externalId
    check(source.provider==='F95'&&typeof id==='string'&&/^[1-9]\d{0,14}$/.test(id)&&!seen.has(id)&&(desktop||catalog))
    seen.add(id)
    if(desktop!==undefined){
      shape(desktop,['installed','version','channel','saveOnly','copies'])
      bool(desktop.installed)
      if('saveOnly' in desktop)bool(desktop.saveOnly)
      check(!(desktop.saveOnly&&desktop.installed)&&!(!desktop.installed&&desktop.version))
      labels(desktop,['version','channel'])
      if('copies' in desktop){
        check(Array.isArray(desktop.copies)&&desktop.copies.length<=50)
        for(const copy of desktop.copies){
          shape(copy,['version','channel','available'])
          bool(copy.available)
          labels(copy,['version','channel'])
          check(!copy.available||desktop.installed&&(!copy.version||!desktop.version||copy.version===desktop.version))
        }
      }
    }
    if(catalog!==undefined){
      shape(catalog,['latestVersion','channel','checkedAt','stale'])
      bool(catalog.stale)
      check(catalog.latestVersion)
      date(catalog.checkedAt)
      labels(catalog,['latestVersion','channel'])
    }
    const existing=known.get(id)
    return {title:existing?.title??'F95 '+id,conflict:!!existing?.conflict,change:{externalId:id,
      baseRevision:existing?.revision??0,inventory:{capturedAt,...record,...(catalog&&{catalog:{...catalog,checkedAt:date(catalog.checkedAt)}})}}}
  })
}
