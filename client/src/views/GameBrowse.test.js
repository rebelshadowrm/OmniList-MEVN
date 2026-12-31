import {afterEach,expect,test,vi} from 'vitest'
import {createSSRApp} from 'vue'
import {renderToString} from 'vue/server-renderer'
import {createMemoryHistory,createRouter} from 'vue-router'
import GameBrowse from './GameBrowse.vue'
import BrowseGrid from '../components/media/BrowseGrid.vue'
import BrowseItem from '../components/BrowseItem.vue'
import GameService from '../services/GameService'
import MediaListService from '../services/MediaListService'
import MediaBrowseView from '../components/media/MediaBrowseView.vue'
import TrackingControls from '../components/media/TrackingControls.vue'
import {mediaConfig} from '../config/mediaTypes'

afterEach(()=>vi.restoreAllMocks())
const id='a'.repeat(24)
function browse(){
  return {...GameBrowse.data(),...GameBrowse.methods,classification:'GAME'}
}

test('game cover and title link to the detail page while the common add button and genre chips remain available',async()=>{
  const router=createRouter({history:createMemoryHistory(),routes:[{path:'/:title(.*)',component:BrowseItem}]})
  await router.push('/games')
  const poster='/api/catalog/artwork/'+'c'.repeat(64)+'?includeAdult=true'
  const html=await renderToString(createSSRApp(BrowseItem,{id,workId:id,mediaPath:'games',title:'Example',
    isLoggedIn:true,genres:['Adventure'],img:poster}).use(router))
  expect(html.split('href="/games/'+id+'"')).toHaveLength(3)
  expect(html).toContain('aria-label="Add to list"')
  expect(html).not.toContain('Open title')
  expect(html).toContain('Adventure')
  expect(html).toContain('includeAdult=true&amp;w=360')
})

test('new filters discard stale results and load external previews after saved pages without mutating the catalog',async()=>{
  const view=browse()
  let finish
  vi.spyOn(GameService,'search').mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
    .mockResolvedValueOnce({results:[{id}],genres:['Puzzle'],more:false})
  vi.spyOn(GameService,'discoverGames').mockResolvedValueOnce({results:[
    {source:'STEAM',externalId:'620',metadata:{title:'Portal 2',tags:['Puzzle']}}],more:false})
  const prior=view.reset()
  view.query='Portal'
  await view.reset()
  finish({results:[{id:'wrong'}],more:true})
  await prior
  await view.loadMore()
  expect(view.results.map(row=>row.id)).toEqual([id,'steam-620'])
  expect(view.done).toBe(true)
  expect(GameService.discoverGames).toHaveBeenCalledWith('STEAM',expect.objectContaining({search:'Portal',page:1}))
})

const hit=(source,externalId,title,steamAppId)=>({source,externalId,metadata:{title,steamAppId}})
const page=(results=[],more=false)=>({results,more,igdb:true})

test('search combines saved, IGDB and Steam hits, keeping distinct editions and prioritizing exact matches',async()=>{
  const view=browse()
  view.query='Portal'
  view.includeAdult=false
  vi.spyOn(GameService,'search').mockResolvedValue(page([{id,catalogEntityId:id,sources:[{source:'STEAM',externalId:'620'}]}]))
  const discover=vi.spyOn(GameService,'discoverGames').mockImplementation(async source=>source==='IGDB'
    ? page([hit('IGDB','1','Portal 2','620'),hit('IGDB','2','Portal','400'),hit('IGDB','3','Portal')])
    : page([hit('STEAM','400','Portal'),hit('STEAM','5','Portal Stories')]))
  await view.reset()
  expect(view.results.map(g=>g.id)).toEqual(['igdb-2','igdb-3',id,'steam-5'])
  for(const source of ['IGDB','STEAM'])expect(discover).toHaveBeenCalledWith(source,
    expect.objectContaining({direct:true,search:'Portal',includeAdult:false,page:1}))
  expect(view.done).toBe(true)
})

test('full IGDB batches skip Steam until needed, then page independently without duplicates',async()=>{
  const view=browse()
  vi.spyOn(GameService,'search').mockResolvedValue(page())
  const discover=vi.spyOn(GameService,'discoverGames')
    .mockResolvedValueOnce(page(Array.from({length:20},(_,i)=>hit('IGDB',String(i+1),'Game '+i,String(i+100))),true))
    .mockResolvedValueOnce(page([hit('IGDB','21','Console')]))
    .mockResolvedValueOnce(page([hit('STEAM','100','Game 0'),hit('STEAM','6','Other')],true))
    .mockResolvedValueOnce(page([hit('STEAM','7','Last')]))
  await view.reset()
  expect(discover).toHaveBeenCalledTimes(1)
  await view.loadMore()
  await view.loadMore()
  expect(discover.mock.calls.map(([source,params])=>[source,params.page])).toEqual([
    ['IGDB',1],['IGDB',2],['STEAM',1],['STEAM',2]])
  expect(view.results).toHaveLength(23)
  expect(view.results.slice(-3).map(g=>g.id)).toEqual(['igdb-21','steam-6','steam-7'])
  expect(view.done).toBe(true)
})

test('Steam covers an IGDB outage and retry only requests the failed page',async()=>{
  const view=browse()
  vi.spyOn(GameService,'search').mockResolvedValue(page())
  const discover=vi.spyOn(GameService,'discoverGames').mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(page([hit('STEAM','6','Other')]))
    .mockResolvedValueOnce(page([hit('IGDB','2','Other','6'),hit('IGDB','7','Console')]))
  await view.reset()
  expect(view.results.map(g=>g.id)).toEqual(['steam-6'])
  expect(view.error).toBeTruthy()
  await view.loadMore()
  expect(discover).toHaveBeenLastCalledWith('IGDB',expect.objectContaining({page:1}))
  expect(view.results.map(g=>g.id)).toEqual(['steam-6','igdb-7'])
  expect(view.done).toBe(true)
})

test('visual novels continue from saved titles into VNDB only',async()=>{
  const view=browse()
  view.classification='VN'
  vi.spyOn(GameService,'search').mockResolvedValueOnce(page([{id}],true)).mockResolvedValueOnce(page())
  const discover=vi.spyOn(GameService,'discoverGames').mockResolvedValue(page([hit('VNDB','v1','Example')]))
  await view.reset()
  expect(discover).not.toHaveBeenCalled()
  await view.loadMore()
  expect(discover).toHaveBeenCalledTimes(1)
  expect(discover).toHaveBeenCalledWith('VNDB',expect.objectContaining({page:1}))
  expect(view.results.map(g=>g.id)).toEqual([id,'v1'])
})

test('rows are complete across batch boundaries and reflow without losing the final partial row',()=>{
  const items=Array.from({length:19},(_,i)=>i)
  const visible=(columns,more=true)=>BrowseGrid.computed.visibleItems.call({items,columns,more})
  expect(visible(3)).toEqual(items.slice(0,18))
  expect(visible(4)).toEqual(items.slice(0,16))
  expect(visible(2)).toEqual(items.slice(0,18))
  expect(visible(1)).toEqual(items)
  items.push(19,20,21)
  expect(visible(3)).toEqual(items.slice(0,21))
  expect(visible(3,false)).toEqual(items)
})

test('short provider cooldowns retry once and abandon stale searches',async()=>{
  vi.useFakeTimers()
  try{
    const view=browse()
    vi.spyOn(GameService,'search').mockResolvedValue({results:[],more:false,igdb:false})
    const error={response:{status:429,headers:{'retry-after':'2'}}}
    const call=vi.spyOn(GameService,'discoverGames').mockRejectedValueOnce(error)
      .mockResolvedValueOnce({results:[],more:false}).mockRejectedValueOnce(error)
    const done=view.reset()
    await vi.advanceTimersByTimeAsync(2000)
    await done
    expect(call).toHaveBeenCalledTimes(2)
    const abandoned=view.reset()
    await vi.advanceTimersByTimeAsync(0)
    view.searchRun++
    await vi.advanceTimersByTimeAsync(2000)
    await abandoned
    expect(call).toHaveBeenCalledTimes(3)
  }finally{vi.useRealTimers()}
})

test('game quick add checks existing status and never resets played progress',async()=>{
  const view=browse()
  const current={_id:'abc',status:'playing',progress:72}
  vi.spyOn(GameService,'state').mockResolvedValue(current)
  const save=vi.spyOn(GameService,'save').mockResolvedValue({...current,status:'caught-up'})
  await view.save({id},{status:'planning'},true)
  expect(save).not.toHaveBeenCalled()
  expect(view.library[id]).toEqual(current)
  await view.save({id},{status:'caught-up',progress:0})
  expect(save).toHaveBeenCalledWith(id,{status:'caught-up'})
})

test('ordinary browse appends pages, drops overlaps, and stops on a repeated page',async()=>{
  const view={...MediaBrowseView.data(),...MediaBrowseView.methods,loading:false,data:[{id:1}],cacheKey:()=>'',requestMedia:vi.fn(async()=>[{id:1},{id:2}])}
  view.resetPages()
  await view.nextPage()
  expect(view.requestMedia).toHaveBeenCalledWith({page:2})
  expect(view.data.map(row=>row.id)).toEqual([1,2])
  await view.nextPage()
  expect(view.ended).toBe(true)
})

test('shared status and decimal rating fields support games and unknown episode totals',async()=>{
  const render=type=>renderToString(createSSRApp(TrackingControls,{entry:true,media:mediaConfig(type),draft:{rating:9.5,status:'planning'}}))
  const html=await render('GAME')
  expect(html).toContain('Up to date')
  expect(html).toContain('step="0.1"')
  expect(html).not.toContain('Follow releases')
  expect(html).not.toContain('Progress (%)')
  expect(await render('ANIME')).toContain('/ ?')
})

test('adding a preview uses the raw Steam ID and preserves the enrolled tracking record',async()=>{
  const view=browse()
  const game={id:'steam-620',preview:{source:'STEAM',externalId:'620',metadata:{title:'Portal 2'}}}
  vi.spyOn(GameService,'import').mockResolvedValue({id})
  vi.spyOn(GameService,'state').mockResolvedValue({_id:'tracked',status:'planning'})
  const save=vi.spyOn(GameService,'save').mockResolvedValue({_id:'tracked',status:'playing'})
  await view.save(game,{status:'playing'},true)
  expect(GameService.import).toHaveBeenCalledWith('STEAM','620','Portal 2')
  expect(save).toHaveBeenCalledWith(id,{status:'playing'})
  expect(view.library[id]._id).toBe('tracked')
  expect(game.id).toBe(id)
  expect(view.saving.size).toBe(0)
})

test('changing visibility reuses the owner status index and a viewer change clears it',async()=>{
  const view=browse()
  view.loggedIn=true
  view.session={user:{_id:'viewer'}}
  view.filter=vi.fn()
  const read=vi.spyOn(MediaListService,'gameCardStates').mockResolvedValue([{_id:'entry',catalogEntityId:id,status:'playing'}])
  await view.readLibrary()
  view.includeAdult=true
  view.changeVisibility()
  expect(read).toHaveBeenCalledTimes(1)
  expect(view.library[id].status).toBe('playing')
  view.loggedIn=false
  GameBrowse.watch.viewer.call(view)
  expect(view.library).toEqual({})
})

test('adult filter starts enabled game discovery alongside saved cards and keeps stale data out',async()=>{
  const view=browse()
  view.includeAdult=false
  let resolve
  const saved=vi.spyOn(GameService,'search').mockResolvedValueOnce(page())
    .mockImplementationOnce(()=>new Promise(done=>{resolve=done})).mockResolvedValueOnce(page())
  const discover=vi.spyOn(GameService,'discoverGames').mockImplementation(async (source,params)=>
    page([hit(source,params.includeAdult?'2':'1','Fixture')]))
  await view.reset()
  view.includeAdult=true
  const pending=view.reset()
  expect(saved).toHaveBeenLastCalledWith(expect.objectContaining({includeAdult:true,cards:true}))
  expect(discover).toHaveBeenLastCalledWith('IGDB',expect.objectContaining({includeAdult:true}))
  view.includeAdult=false
  await view.reset()
  resolve(page([{id}]))
  await pending
  expect(view.results.map(g=>g.id)).toEqual(['igdb-1','steam-1'])
})

test('default game discovery leads with store releases and score still sorts across catalogs',async()=>{
  const view=browse()
  view.includeAdult=true
  vi.spyOn(GameService,'search').mockResolvedValue(page([{id,averageScore:95,sources:[{source:'F95'}]}]))
  vi.spyOn(GameService,'discoverGames').mockImplementation(async source=>source==='IGDB'
    ? page([hit('IGDB','7','New release')]) : page())
  await view.reset()
  expect(view.results.map(g=>g.id)).toEqual(['igdb-7',id])
  view.sort='score'
  await view.reset()
  expect(view.results.map(g=>g.id)).toEqual([id,'igdb-7'])
})
