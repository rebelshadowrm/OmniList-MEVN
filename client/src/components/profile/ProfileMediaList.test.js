import {expect, test, vi} from 'vitest'
import {axiosAuth} from '../../axiosInterceptor'
import {createSSRApp} from 'vue'
import {renderToString} from 'vue/server-renderer'
import {createMemoryHistory, createRouter} from 'vue-router'
import ProfileMediaList from './ProfileMediaList.vue'
import Header from '../Header.vue'
import useUser from '../../composables/user'

const url = 'https://reader.example.test/series/fixture/chapter/35?view=page#panel-2'
test('My List opens the signed-in profile directly on the list tab', async () => {
  const router = createRouter({history:createMemoryHistory(),routes:[{path:'/:pathMatch(.*)*',component:ProfileMediaList}]})
  await router.push('/discovery')
  const {setUser} = useUser()
  setUser({userName:'sample-reader'})
  try {
    const page = await renderToString(createSSRApp(Header).use(router))
    expect(page).toMatch(/href="\/profile\/sample-reader\?section=list"[^>]*>My List<\/a>/)
  } finally {
    setUser(null)
  }
})

async function listPage(props, query = {}) {
  const router = createRouter({history:createMemoryHistory(),routes:[{path:'/:pathMatch(.*)*',component:ProfileMediaList}]})
  await router.push({path:'/profile/example', query:{section:'list', ...query}})
  const app = createSSRApp(ProfileMediaList, props)
  app.use(router)
  return renderToString(app)
}

test('game coverage counts and owner-only private detail links follow the source filter', async () => {
  const rows = ['Needs details','F95 only','VNDB only','Both present'].map((title,i) => ({
    _id:String(i+1).repeat(24),title,mediaType:'GAME',status:'planning',gameLinks:{
      f95:Boolean(i&1),vndb:Boolean(i&2),review:i===0,privatePage:i===0,
    },
  }))
  for (const [links, wanted] of [['neither',[0]],['review',[0]],['complete',[1,2,3]],['f95',[1]],['vndb',[2]],['no-f95',[0,2]],['no-vndb',[0,1]],['both',[3]]]) {
    const page = await listPage({ownerId:'owner',rows}, {medium:'game',links})
    rows.forEach(({title},i) => expect(page.includes(title)).toBe(wanted.includes(i)))
    expect(page).not.toContain('/library#tracking-')
  }
  const publicGame = {...rows[0],externalId:rows[0]._id,gameLinks:{...rows[0].gameLinks,privatePage:false}}
  const publicPage = await listPage({ownerId:'owner',rows:[publicGame]}, {medium:'game',links:'review'})
  expect(publicPage).toContain('/games/' + publicGame.externalId)
  expect(publicPage).not.toContain('Check a match')
  const visitor = await listPage({rows:[{...publicGame,gameLinks:undefined}]}, {medium:'game'})
  expect(visitor).toContain('/games/' + publicGame.externalId)
  expect(visitor).not.toContain('Check a match')
  const complete = await listPage({ownerId:'owner',rows}, {medium:'game',links:'complete',source:'vndb'})
  expect(complete).toContain('VNDB only')
  expect(complete).not.toContain('F95 only')
  expect(complete).not.toContain('Needs details')
  expect(complete).not.toContain('Both present')
  expect(await listPage({rows}, {medium:'game'})).not.toContain('/library#tracking-')
})

async function render(ownerId, location = url) {
  return listPage({ownerId, compact:true, rows:[{
    _id:'tracking', workId:'edition', mediaType:'MANGA', title:'Synthetic Editions', status:'reading',
    reading:{url:location,chapter:'35',resolution:'ambiguous',review:true,order:0},
  }]})
}

test('owner sees the canonical media page and cover without private reader actions', async () => {
  const page = await render('owner')
  expect(page).not.toContain('Continue Reading')
  expect(page).not.toContain(url)
  expect(page).toContain('table-img-row')
  expect(page).not.toContain('Review edition')
  expect(page).toContain('href="/manga/edition"')
})

test('visitors and non-HTTPS locations cannot render a reader link', async () => {
  expect(await render(null)).not.toContain(url)
  expect(await render('owner','http://reader.example.test')).not.toContain('Continue Reading')
})

const row = (title, fields = {}) => ({_id:title, title, mediaType:'ANIME', status:'completed', ...fields})
const titles = page => [...page.matchAll(/aria-label="Rating for ([^"]+)"/g)].map(match => match[1])

test('sorts and filters the entire list before rendering a page', async () => {
  const rows = Array.from({length:101}, (_, index) => row('Title ' + (index + 1), {progress:index}))
  rows.push(row('Paused', {status:'paused', progress:200, mediaType:'MANGA'}))
  const page = await listPage({rows}, {sort:'progress',status:'completed'})
  expect(titles(page)).toHaveLength(100)
  expect(titles(page)[0]).toBe('Title 101')
  expect(titles(page).at(-1)).toBe('Title 2')
  expect(page).toContain('Show more (100 of 101)')
  expect(page).toMatch(/table-progress-head[^>]*aria-sort="descending"/)
  const paused = await listPage({rows, compact:true}, {medium:'manga',status:'on-hold'})
  expect(titles(paused)).toEqual(['Paused'])
  expect(paused).toContain('Manga · On Hold')
  expect(paused).not.toContain('table-progress-head')
})

test('keeps unrated titles last in either direction and counts zero progress', async () => {
  const rows = [row('Low', {rating:4, progress:0}), row('Unrated', {rating:0, progress:4}),
    row('High', {rating:9.5, progress:2}), row('Blank', {rating:-1, progress:-1})]
  expect(titles(await listPage({rows}, {sort:'rating-asc'}))).toEqual(['Low','High','Blank','Unrated'])
  expect(titles(await listPage({rows}, {sort:'rating'}))).toEqual(['High','Low','Blank','Unrated'])
  expect(titles(await listPage({rows}, {sort:'progress-asc'}))).toEqual(['Low','High','Unrated','Blank'])
  expect(titles(await listPage({rows}, {rating:'9-plus'}))).toEqual(['High'])
})

test('uses verified detail routes without making private imports editable', async () => {
  const rows = [row('Native', {aniListId:'12', workId:'alternate', editable:false}),
    row('MAL', {externalId:'13', workId:'shared'}), row('Kitsu', {externalId:'14'})]
  const page = await listPage({rows, ownerId:'owner'})
  expect(page).toContain('href="/anime/12"')
  expect(page).toContain('href="/anime/shared"')
  expect(page).not.toContain('/anime/alternate')
  expect(page).not.toMatch(/\/anime\/(13|14)/)
  expect(page).toMatch(/<input[^>]*step="0.1"[^>]*disabled[^>]*aria-label="Rating for Native"/)
})

test('long reading queues stay bounded and respect the active medium', async () => {
  const rows = Array.from({length:10}, (_,i) => ({_id:String(i+1).padStart(24,'0'),title:'Series '+i,
    mediaType:'MANGA',status:'reading',reading:{url,order:i}}))
  const page=await listPage({rows,ownerId:'owner'})
  expect(page).toContain('10 titles')
  expect(page).not.toContain('Show more saved places')
  expect(await listPage({rows,ownerId:'owner'},{medium:'game'})).not.toContain('Continue Reading')
  expect(ProfileMediaList.computed.scopedRows.call({rows,medium:'all',query:'series-4'})).toEqual([rows[4]])
})

test('column toggles preserve list filters and a medium change clears the previous status', () => {
  let query
  const list = {...ProfileMediaList.methods, $router:{replace:location => { query = location.query }},
    medium:'manga', status:'watching', sort:'title', rating:'9-plus'}
  list.sortBy('title')
  expect(query).toEqual({section:'list', medium:'manga', status:'watching', sort:'title-desc', rating:'9-plus'})
  list.sort = query.sort
  list.sortBy('title')
  expect(query.sort).toBeUndefined()
  list.sort = 'rating'
  list.sortBy('rating')
  expect(query.sort).toBe('rating-asc')
  list.setFilter('medium','anime')
  expect(query).toEqual({section:'list', medium:'anime', sort:'rating', rating:'9-plus'})
})

test('game and visual novel filters are disjoint, and a decimal score qualifies for minimum ratings',async()=>{
  const rows=[{_id:'1',title:'First',mediaType:'GAME',rating:8.5,classifications:['AVN'],status:'planning'},
    {_id:'2',title:'Second',mediaType:'GAME',rating:7,status:'playing'}]
  expect(titles(await listPage({rows},{medium:'vn',rating:'8-plus'}))).toEqual(['First'])
  expect(titles(await listPage({rows},{medium:'game'}))).toEqual(['Second'])
})

test('paginated profile sends full filters, appends pages once and ignores an older page after switching tabs',async()=>{
  const view={...ProfileMediaList.data(),...ProfileMediaList.methods,username:'example',ownerId:null}
  view.pageFilters={search:'example',sort:'rating',status:'completed',medium:'manga',genre:['Action']}
  const reply=(ids,more=false)=>({data:{rows:ids.map(_id=>({_id})),more,count:3,statuses:['completed'],isOwner:false}})
  let late
  const api=vi.spyOn(axiosAuth,'get').mockResolvedValueOnce(reply(['one','two'],true))
    .mockResolvedValueOnce(reply(['two','three']))
    .mockImplementationOnce(()=>new Promise(resolve=>{late=resolve}))
    .mockResolvedValueOnce(reply(['new']))
  try{
    ProfileMediaList.watch.pageFilters.handler.call(view,view.pageFilters)
    await vi.waitFor(()=>expect(view.busy).toBe(false))
    expect(api).toHaveBeenCalledWith('/api/profile/example',expect.objectContaining({params:{...view.pageFilters,page:1}}))
    expect(ProfileMediaList.computed.count.call(view)).toBe(3)
    await view.loadPage(2)
    expect(view.result.rows.map(row=>row._id)).toEqual(['one','two','three'])
    const earlier=view.loadPage(3)
    view.pageFilters={...view.pageFilters,medium:'game'}
    ProfileMediaList.watch.pageFilters.handler.call(view,view.pageFilters)
    late(reply(['unwanted']))
    await earlier
    expect(view.result.rows.map(row=>row._id)).toEqual(['new'])
    expect(view.page).toBe(1)
  }finally{view.cancel();api.mockRestore()}
})

test('a desktop profile renders the received page, total and matching status tabs',async()=>{
  const router=createRouter({history:createMemoryHistory(),routes:[{path:'/:pathMatch(.*)',component:ProfileMediaList}]})
  await router.push('/profile/example?section=list&medium=anime')
  const paged={...ProfileMediaList,watch:{},data:()=>({...ProfileMediaList.data(),page:1,
    result:{count:81,more:true,statuses:['completed'],genres:['Action'],rows:[row('Paged title',{rating:9.5})]}})}
  const html=await renderToString(createSSRApp(paged,{username:'example'}).use(router))
  expect(html).toContain('81 titles')
  expect(html).toContain('Show more (1 of 81)')
  expect(html).toContain('Paged title')
  expect(html).toContain('Completed')
})
