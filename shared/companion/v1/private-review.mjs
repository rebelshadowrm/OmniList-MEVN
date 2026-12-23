// Private review files are data, never instructions. Neither a candidate nor a
// prior personal decision verifies a public catalog record.
const maxId=/^[1-9]\d{0,17}$/
const gameId=/^[1-9]\d{0,14}$/
const providers={
  F95:'https://f95zone.to/threads/',
  MANGABAKA:'https://mangabaka.org/manga/',
  KITSU:'https://kitsu.io/manga/',
  MANGAUPDATES:'https://api.mangaupdates.com/v1/series/',
  ANILIST:'https://anilist.co/manga/',
}
export const reasons={
  source:'Exact archived source ID',bundled:'ID in package evidence',title:'Matching title',alias:'Matching alternate title',
  creator:'Shared credit',publisher:'Shared publisher',version:'Matching version',ordinary:'Ordinary matcher choice',
  cached:'Local catalog record',search:'Retained search result',inventory:'Installation evidence',
  competing:'Competing candidate',conflict:'Conflicting credits or identity',edition:'Edition needs review',
  incomplete:'Missing evidence',different:'Different medium',related:'Related name',filename:'Filename hint',
}
export const sources={reading:'Reading position',inventory:'Inventory snapshot',archive:'Archived F95 thread'}
const check=value=>{if(!value)throw Error('Invalid private review data.')}
const shape=(value,keys)=>check(value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(k=>keys.includes(k)))
const text=(s,n)=>check(typeof s==='string'&&s.length<=n&&s.trim()&&
  !/[\p{Cc}\p{Cf}\\]|:\/\/|\b(?:file|ftp|data|https?):|(?:^|\s)(?:\w:|~|\.\.?)?\/\S|(?:^|[\s?&#])(?:token|password|cookie|secret|session|auth|key|api_key)\s*[:=]|\bBearer\s/iu.test(s))
const array=(list,n,fn)=>{check(Array.isArray(list)&&list.length<=n);list.forEach(fn)}
const own=(value,k)=>Object.prototype.hasOwnProperty.call(value,k)
export function linkFor(ref){
  if(!ref||!own(providers,ref.provider)||typeof ref.externalId!=='string'||
    !(ref.provider==='F95'?gameId:maxId).test(ref.externalId))return null
  return providers[ref.provider]+ref.externalId+(ref.provider==='F95'?'/':'')
}
export function readTarget(value,provider) {
  const raw=value.trim()
  if(maxId.test(raw)){
    const result={provider,externalId:raw}
    return linkFor(result)?result:null
  }
  let url
  try{url=new URL(raw)}catch{return null}
  if(!/^https?:$/.test(url.protocol)||url.username||url.password||url.port||/[\s\\]/.test(raw))return null
  if(provider==='F95'){
    if(!/^(?:www\.)?f95zone\.(?:to|com|ninja)$/i.test(url.hostname))return null
    const externalId=/^\/threads\/(?:[^/]+\.)?([1-9]\d{0,14})(?:\/(?:page-\d+|post-\d+|unread|latest|jump-to-new))?\/?$/i.exec(url.pathname)?.[1]
    return externalId?{provider,externalId}:null
  }
  for(const [key,base] of Object.entries(providers)){
    const root=new URL(base)
    if(key==='F95'||url.hostname!==root.hostname||!url.pathname.startsWith(root.pathname))continue
    const id=url.pathname.slice(root.pathname.length).split('/')[0]
    if(maxId.test(id))return {provider:key,externalId:id}
  }
  if(/^(?:www\.)?mangaupdates\.com$/.test(url.hostname)){
    const old=/^\/series\.html$/.test(url.pathname)?url.searchParams.get('id'):null
    if(old&&maxId.test(old))return {provider:'MANGAUPDATES',externalId:old}
  }
  return null
}
// Run identical checks before a local preview shows a link and before the
// Website stores it. Reopening is an explicit navigation, never a server fetch.
export function safeReturnUrl(raw,reader=true) {
  if(typeof raw!=='string'||!raw.length||raw.length>2048)return false
  let url,decoded
  try{url=new URL(raw);decoded=decodeURIComponent(raw)}catch{return false}
  if(!/^https?:\/\//i.test(raw)||/[\s\\]/u.test(raw)||url.username||url.password||url.port||
    /[\p{Cc}\p{Cf}\\]|(?:^|[\s?&#;])(?:token|auth(?:orization)?|access[_-]?token|refresh[_-]?token|key|password|cookie|session(?:id)?|secret|sig(?:nature)?|x-amz-[a-z-]+|api[_-]?key|expires?|omnilist-code|_xfToken|_xfRedirect|redirect(?:_uri)?|download)\s*[:=]/iu.test(decoded)||
    /\/(?:attachments|downloads?|mirrors?|login|logout|oauth|auth|redirect)(?:[/.?#]|$)|\.(?:zip|rar|exe|7z)(?:[?#]|$)/i.test(decoded))return false
  if(!reader)return true
  if(/(?:^|\.)anilist\.co\.*$/i.test(url.hostname))return false
  return url.hostname.includes('.')&&!/^[\d.]+$/.test(url.hostname)&&!url.hostname.startsWith('[')&&
    !/(?:^|\.)(?:localhost|local|internal|home|lan|f95zone\.(?:to|ninja|com)|mega\.nz|mediafire\.com|pixeldrain\.com|gofile\.io)\.?$/i.test(url.hostname)
}
export function validateReviewRecord(record){
  shape(record,['key','source','title','aliases','credit','version','chapter','url','capturedAt','candidates','threadId','copies'])
  check(typeof record.key==='string'&&/^[a-f0-9]{64}$/.test(record.key)&&own(sources,record.source))
  text(record.title,240)
  if(own(record,'aliases'))array(record.aliases,40,v=>text(v,240))
  if(own(record,'credit'))text(record.credit,160)
  for(const key of ['chapter','version'])if(own(record,key))text(record[key],80)
  if(own(record,'copies'))check(Number.isInteger(record.copies)&&record.copies>=1&&record.copies<=5000)
  check(typeof record.capturedAt==='string'&&new Date(record.capturedAt).toISOString()===record.capturedAt)
  if(record.source==='reading'){
    check(safeReturnUrl(record.url)&&!own(record,'version'))
  }else check(!own(record,'url'))
  if(record.source==='archive')check(typeof record.threadId==='string'&&gameId.test(record.threadId))
  else check(!own(record,'threadId'))
  const ids=new Set()
  array(record.candidates,5,c=>{
    shape(c,['provider','externalId','title','credit','publisher','version','evidence'])
    const url=linkFor(c)
    check(url&&!ids.has(url)&&(record.source==='reading')===(c.provider!=='F95'))
    ids.add(url)
    text(c.title,240)
    for(const key of ['credit','publisher','version'])if(own(c,key))text(c[key],key==='version'?80:160)
    array(c.evidence,18,k=>check(typeof k==='string'&&own(reasons,k)))
  })
  return record
}
export function parseReviewFile(file) {
  shape(file,['format','version','records'])
  check(file.format==='omnilist.private-review'&&file.version===1)
  const keys=new Set()
  array(file.records,5000,r=>{
    validateReviewRecord(r)
    check(!keys.has(r.key))
    keys.add(r.key)
  })
  check(keys.size)
  return file.records
}
const folded=s=>String(s??'').toLowerCase().normalize('NFKD').replace(/[\p{M}\p{P}\p{Z}]/gu,'')
// A high confidence group is still only a preview and always requires approval.
// Keep competing candidates and any conflicting evidence out of group approval.
export function suggested(record) {
  if(record.candidates.length!==1)return null
  const [c]=record.candidates
  const proof=new Set(c.evidence)
  if(['edition','conflict','different','competing','incomplete'].some(k=>proof.has(k)))return null
  if(record.source==='archive')return c.externalId===record.threadId&&proof.has('source')?c:null
  const title=[record.title,...(record.aliases??[])].some(n=>folded(n)&&folded(n)===folded(c.title))
  const credit=record.credit&&c.credit&&folded(record.credit)===folded(c.credit)&&proof.has('creator')
  return (title&&credit||proof.has('bundled')&&title)?c:null
}
export function sourceLink(record){
  return record.source==='reading'?record.url:record.source==='archive'?linkFor({provider:'F95',externalId:record.threadId}):null
}
