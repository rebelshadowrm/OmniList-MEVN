import {afterEach,expect,test,vi} from 'vitest'
import {createSSRApp} from 'vue'
import {renderToString} from 'vue/server-renderer'
import {createMemoryHistory,createRouter} from 'vue-router'
import Game from './Game.vue'
import AdminPanel from './AdminPanel.vue'
import GameService from '../services/GameService'
import ThreadService from '../services/ThreadService'
import useUser from '../composables/user'

vi.mock('../services/GameService',() => ({
  default:{detail:vi.fn(),state:vi.fn(),suggestions:vi.fn(),favoriteState:vi.fn(),save:vi.fn(),link:vi.fn(),remove:vi.fn()},
  errorMessage:error => error.message,
}))
vi.mock('../services/ThreadService',() => ({
  default:{getDiscussionsByMedia:vi.fn(),getReviewsByMedia:vi.fn()},
}))
vi.mock('../components/media/MediaDiscussions.vue',() => ({default:{render:() => null}}))
vi.mock('../components/media/MediaReviews.vue',() => ({default:{render:() => null}}))
vi.mock('../components/admin/AdminWorkReview.vue',() => ({default:{props:['reviewId'],render() { return this.reviewId }}}))
vi.mock('../components/admin/AdminUserList.vue',() => ({default:{render:() => null}}))
vi.mock('../components/admin/AdminThreadReports.vue',() => ({default:{render:() => null}}))
vi.mock('../components/admin/AdminCommentReports.vue',() => ({default:{render:() => null}}))
const oldId = 'a'.repeat(24), id = 'b'.repeat(24), otherId = 'c'.repeat(24)
const page = id => ({id,title:{userPreferred:'Title ' + id},classifications:[],communityRating:{count:0},
  sources:[],workState:'identified',entityRef:{key:'OMNILIST:GAME:' + id},provenance:{title:{},description:{}}})
const makeRouter = () => createRouter({history:createMemoryHistory(),routes:[
  {name:'Game',path:'/games/:id',component:Game},
  {name:'AdminPanel',path:'/admin',component:AdminPanel},
]})

async function gameView(initial) {
  const router = makeRouter()
  await router.push('/games/' + initial + '?section=editions#reviews')
  const view = {...Game.data(),...Game.methods,$router:router,loggedIn:true,session:{user:{role:'ADMIN'}}}
  Object.defineProperty(view,'$route',{get:() => router.currentRoute.value})
  for (const [name,get] of Object.entries(Game.computed)) Object.defineProperty(view,name,{get})
  GameService.detail.mockImplementation(async key => page(key === oldId ? id : key))
  GameService.state.mockResolvedValue(null)
  GameService.favoriteState.mockResolvedValue({favorite:false})
  GameService.suggestions.mockResolvedValue([])
  return view
}

afterEach(() => vi.resetAllMocks())

test('a retired ID is replaced in history before any secondary read or edit',async () => {
  const view = await gameView(oldId)
  await view.load()
  expect(view.$route.fullPath).toBe('/games/' + id + '?section=editions#reviews')
  expect(view.game).toBeNull()
  await view.remove()
  expect(GameService.remove).not.toHaveBeenCalled()
  for (const read of [GameService.state,GameService.suggestions,GameService.favoriteState,
    ThreadService.getDiscussionsByMedia,ThreadService.getReviewsByMedia]) expect(read).not.toHaveBeenCalled()
  // The Game route reuses this component and its gameId watcher starts the new load.
  await view.load()
  expect(view.game.id).toBe(id)
  expect(ThreadService.getDiscussionsByMedia).toHaveBeenCalledExactlyOnceWith('GAME',id)
  expect(ThreadService.getReviewsByMedia).toHaveBeenCalledExactlyOnceWith('GAME',id)
  for (const read of [GameService.state,GameService.suggestions,GameService.favoriteState]) {
    expect(read).toHaveBeenCalledExactlyOnceWith(id)
  }
  await view.remove()
  expect(GameService.remove).toHaveBeenCalledExactlyOnceWith(id)
})

test('late responses cannot redirect away from a different page or an unmounted view',async () => {
  const view = await gameView(oldId)
  let finish
  GameService.detail.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const pending = view.load()
  await view.$router.push('/games/' + otherId)
  await view.load()
  finish(page(id))
  await pending
  expect(view.game.id).toBe(otherId)
  expect(view.$route.params.id).toBe(otherId)
  await view.$router.push('/games/' + oldId)
  const last = view.load()
  Game.beforeUnmount.call(view)
  await last
  expect(view.$route.params.id).toBe(oldId)
})

test('a save from the previous game cannot replace another draft or unlock its pending action',async () => {
  const view = await gameView(id)
  await view.load()
  let finishSave,finishRemove
  GameService.save.mockImplementationOnce(() => new Promise(resolve => { finishSave = resolve }))
  const pending = view.save()
  await view.$router.push('/games/' + otherId)
  await view.load()
  GameService.remove.mockImplementationOnce(() => new Promise(resolve => { finishRemove = resolve }))
  const removing = view.remove()
  finishSave({notes:'Old draft',rating:10})
  await pending
  expect(view.draft).toEqual({status:'planning',rating:''})
  expect(view.message).toBe('')
  expect(view.busy).toBe(true)
  finishRemove()
  await removing
  expect(view.busy).toBe(false)
})

test('late suggestion responses cannot replace another page or initiate its requests',async () => {
  const view = await gameView(id)
  await view.load()
  let finish
  GameService.link.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const pending = view.acceptSuggestion({source:'F95',externalId:'112936'})
  await view.$router.push('/games/' + otherId)
  await view.load()
  finish(page(id))
  await pending
  expect(view.game.id).toBe(otherId)
  expect(GameService.suggestions.mock.calls).toEqual([[id],[otherId]])
  expect(view.message).toBe('')
})

test('a stale mutation blocks further edits until the page is reloaded',async () => {
  const view = await gameView(id)
  await view.load()
  GameService.save.mockRejectedValueOnce({message:'Page changed.',response:{status:409}})
  await view.save()
  expect(view.error).toMatch(/Reload/)
  await view.remove()
  expect(GameService.remove).not.toHaveBeenCalled()
  await view.load()
  expect(view.locked).toBe(false)
})

test('a failed library read never enables a save with empty defaults',async () => {
  const view = await gameView(id)
  GameService.state.mockRejectedValueOnce(new Error('Library unavailable'))
  await view.load()
  expect(view.error).toBe('Library unavailable')
  await view.save()
  expect(GameService.save).not.toHaveBeenCalled()
})

test('only administrators get a direct review link on a complete game',async () => {
  const router = makeRouter()
  await router.push('/games/' + id)
  const render = () => renderToString(createSSRApp({...Game,data:() => ({...Game.data(),game:page(id)})},{id}).use(router))
  const {setUser} = useUser()
  try {
    setUser({_id:'owner',role:'ADMIN'})
    expect(await render()).toContain('href="/admin?review=' + id + '"')
    await router.push('/admin?review=' + id)
    expect(await renderToString(createSSRApp(AdminPanel).use(router))).toContain(id)
    setUser({_id:'viewer',role:'USER'})
    expect(await renderToString(createSSRApp(AdminPanel).use(router))).not.toContain(id)
    await router.push('/games/' + id)
    expect(await render()).not.toContain('/admin?review=')
  } finally { setUser(null) }
})

test('games use the same media layout with source links and no public editing form',async () => {
  const router=makeRouter()
  await router.push('/games/'+id)
  const game={...page(id),sources:[{source:'VNDB',externalId:'v17',url:'https://vndb.org/v17',metadata:{currentVersion:'1.2'}}]}
  const html=await renderToString(createSSRApp({...Game,data:()=>({...Game.data(),game})},{id}).use(router))
  expect(html).toContain('media-grid')
  expect(html).toContain('href="https://vndb.org/v17"')
  expect(html).toContain('1.2')
  expect(html).not.toContain('Catalog editing')
  expect(html).not.toContain('<form')
  expect(html).not.toContain('Characters')
})
test('changing a game rating saves only the changed field on the existing account entry',async()=>{
  const view=await gameView(id)
  const prior={status:'playing',rating:6.5,progress:50,notes:'preserve',following:true,installedVersion:{value:'1.0'}}
  GameService.state.mockResolvedValueOnce(prior)
  await view.load()
  view.draft.rating=8
  GameService.save.mockResolvedValueOnce({...prior,rating:8})
  await view.save()
  expect(GameService.save).toHaveBeenCalledWith(id,{rating:8})
})

test('clearing a rating preserves unset progress and editing status preserves an unrated game',async()=>{
  const view=await gameView(id)
  const prior={status:'playing',rating:8,progress:-1}
  GameService.state.mockResolvedValueOnce(prior)
  await view.load()
  view.draft.rating=0
  GameService.save.mockResolvedValueOnce({...prior,rating:-1})
  await view.save()
  expect(GameService.save).toHaveBeenLastCalledWith(id,{rating:null})
  view.draft.status='completed'
  GameService.save.mockResolvedValueOnce({...prior,status:'completed',rating:-1})
  await view.save()
  expect(GameService.save).toHaveBeenLastCalledWith(id,{status:'completed'})
})
