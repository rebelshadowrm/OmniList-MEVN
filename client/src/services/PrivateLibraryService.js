import {axiosAuth} from '../axiosInterceptor'

const root='/api/companion/v1'
export function privateLibrary(owner,signal) {
  const request=async(path,body)=>{
    const headers={'X-OmniList-Owner':owner}
    if(body)headers['Idempotency-Key']=crypto.randomUUID()
    const config={headers,signal}
    const {data}=body?await axiosAuth.post(root+path,body,config):await axiosAuth.get(root+path,config)
    if(signal.aborted||data.ownerId!==owner)throw Error('The library changed. Sign in again.')
    return data
  }
  async function all(path) {
    const cursors=new Set(),seen=new Set(),rows=[]
    let cursor
    do{
      const result=await request(path+(cursor?'?after='+encodeURIComponent(cursor):''))
      if(!Array.isArray(result.rows)||cursors.has(result.next))throw Error('Invalid library page. Reload to try again.')
      for(const row of result.rows){
        if(!row.id||seen.has(row.id))throw Error('The library changed. Reload to see a complete list.')
        seen.add(row.id)
        rows.push(row)
      }
      cursor=result.next
      cursors.add(cursor)
    }while(cursor)
    return rows
  }
  const games='/game-interests'
  return {
    allGames:()=>all(games),
    manage:(action,rows)=>request(games+'/manage',{action,rows,confirmed:true}),
    enrich:(row,checkRelease=false)=>request(games+'/enrich',{externalId:row.externalId,baseRevision:row.revision,confirmed:true,checkRelease}),
    filters:body=>request(games+'/filters',body),
    links:()=>all('/reading-links'),
    saveLink:body=>request('/reading-links',body),
    reading:()=>all('/reading-shelf'),
    decisions:()=>all('/personal-review'),
    review:(action,rows)=>request('/personal-review',{action,rows,confirmed:true}),
  }
}
