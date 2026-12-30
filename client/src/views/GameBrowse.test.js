import {afterEach,expect,test,vi} from 'vitest'
import {createSSRApp} from 'vue'
import {renderToString} from 'vue/server-renderer'
import {createMemoryHistory,createRouter} from 'vue-router'
import GameBrowse from './GameBrowse.vue'
import BrowseItem from '../components/BrowseItem.vue'
import GameService from '../services/GameService'
import MediaBrowseView from '../components/media/MediaBrowseView.vue'
import TrackingControls from '../components/media/TrackingControls.vue'
import {mediaConfig} from '../config/mediaTypes'

afterEach(()=>vi.restoreAllMocks())
const id='a'.repeat(24)
function browse(){
  return {...GameBrowse.data(),...GameBrowse.methods,classification:'GAME',provider:'STEAM'}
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

test('a blank local catalog immediately discovers Steam games, and IGDB can return existing OmniList pages',async()=>{
  const view=browse()
  vi.spyOn(GameService,'search').mockResolvedValue({results:[],more:false,igdb:true})
  const discover=vi.spyOn(GameService,'discoverGames').mockResolvedValueOnce({results:[
    {source:'STEAM',externalId:'620',metadata:{title:'Portal 2'}}],more:false})
  await view.reset()
  expect(view.hasIgdb).toBe(true)
  expect(view.results[0].id).toBe('steam-620')
  view.catalog=view.provider='IGDB'
  discover.mockResolvedValueOnce({results:[{id,catalogEntityId:id},
    {source:'IGDB',externalId:'13',metadata:{title:'Console'}}],more:false})
  await view.reset()
  expect(discover).toHaveBeenLastCalledWith('IGDB',expect.objectContaining({direct:true}))
  expect(view.results.map(g=>g.id)).toEqual([id,'igdb-13'])
  view.catalog='saved'
  await view.reset()
  expect(discover).toHaveBeenCalledTimes(2)
})

test('short provider cooldowns retry once and abandon stale searches',async()=>{
  vi.useFakeTimers()
  try{
    const view=browse()
    view.catalog='STEAM'
    const error={response:{status:429,headers:{'retry-after':'2'}}}
    const call=vi.spyOn(GameService,'discoverGames').mockRejectedValueOnce(error)
      .mockResolvedValueOnce({results:[],more:false}).mockRejectedValueOnce(error)
    const done=view.reset()
    await vi.advanceTimersByTimeAsync(2000)
    await done
    expect(call).toHaveBeenCalledTimes(2)
    const abandoned=view.reset()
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
