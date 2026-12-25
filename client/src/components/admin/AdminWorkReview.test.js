import {afterEach,expect,test,vi} from 'vitest'
import {createSSRApp,effectScope} from 'vue'
import {renderToString} from 'vue/server-renderer'
import {createMemoryHistory,createRouter} from 'vue-router'
import {axiosAuth} from '../../axiosInterceptor'
import AdminWorkReview from './AdminWorkReview.vue'
import * as review from './useWorkReview'

vi.mock('../../axiosInterceptor',() => ({axiosAuth:{get:vi.fn(),post:vi.fn()}}))

const endpoint = '/api/admin/work-review'
const first = {id:'a'.repeat(24),kind:'GAME',title:'City Lights',revision:4,adult:'unknown',reviewHash:'preview-a',
  workState:'identified',description:'A night in the city.',externalRefs:[{provider:'F95',externalId:'112936'}]}
const second = {...first,id:'b'.repeat(24),revision:7,title:'City Lights Remastered',reviewHash:'preview-b',
  externalRefs:[{provider:'VNDB',externalId:'v654'}]}
const draft = {...first,workState:'details-under-review',missing:['description'],description:''}
let scope

async function open(work) {
  scope = effectScope()
  const state = scope.run(() => review.useWorkReview())
  axiosAuth.get.mockResolvedValueOnce({data:work})
  await state.open(work.id.toUpperCase())
  expect(axiosAuth.get).toHaveBeenCalledWith(endpoint + '/' + work.id)
  return state
}
async function render(state) {
  const router = createRouter({history:createMemoryHistory(),routes:[{path:'/:pathMatch(.*)*',component:AdminWorkReview}]})
  await router.push('/admin')
  vi.spyOn(review,'useWorkReview').mockReturnValueOnce(state)
  return renderToString(createSSRApp(AdminWorkReview).use(router))
}
async function preview(state,other = second) {
  state.targetId.value = other.id
  axiosAuth.get.mockResolvedValueOnce({data:other})
  await state.compare()
}
afterEach(() => {
  scope.stop()
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

test('an admin can compare two complete games by ID and must confirm the revisions on screen',async () => {
  const state = await open(first)
  state.targetId.value = first.id.toUpperCase()
  await state.compare()
  expect(state.error.value).toContain('different OmniList ID')
  expect(axiosAuth.get).toHaveBeenCalledTimes(1)
  await preview(state)
  const page = await render(state)
  for (const game of [first,second]) {
    expect(page).toContain('href="/games/' + game.id + '"')
    expect(page).toContain(game.title)
    expect(page).toContain('Revision ' + game.revision)
    expect(page).toContain(game.externalRefs[0].provider + ' · ' + game.externalRefs[0].externalId)
  }
  expect(page).not.toContain('Fill in details')
  expect(page).toMatch(/disabled[^>]*>Confirm merge/)
  await state.merge()
  expect(axiosAuth.post).not.toHaveBeenCalled()
  state.confirmed.value = true
  state.targetId.value = 'c'.repeat(24)
  expect(state.target.value).toBeNull()
  expect(state.confirmed.value).toBe(false)
  await state.merge()
  expect(axiosAuth.post).not.toHaveBeenCalled()
  await preview(state)
  state.confirmed.value = true
  axiosAuth.post.mockResolvedValueOnce({data:{...first,mergedInto:second.id}})
  axiosAuth.get.mockResolvedValueOnce({data:{rows:[]}})
  await state.merge()
  expect(axiosAuth.post).toHaveBeenCalledExactlyOnceWith(endpoint + '/' + first.id,
    {action:'merge',baseRevision:4,targetId:second.id,targetRevision:7,compatibleProgress:true,
      reviewHash:'preview-a',targetReviewHash:'preview-b'})
  expect(axiosAuth.get).toHaveBeenCalledTimes(4)
  const result = await render(state)
  expect(result).toContain('href="/games/' + second.id + '"')
  expect(result).not.toContain('Compare entries')
})

test('changed game fields are saved on the same ID without overriding unchanged provider data',async () => {
  const state = await open(draft)
  expect(await render(state)).toContain('Still needed · synopsis')
  await state.enrich()
  expect(axiosAuth.post).not.toHaveBeenCalled()
  state.title.value = 'City Lights II'
  axiosAuth.post.mockResolvedValueOnce({data:{...draft,title:state.title.value,revision:5}})
  axiosAuth.get.mockResolvedValueOnce({data:{rows:[draft]}})
  await state.enrich()
  expect(axiosAuth.post).toHaveBeenNthCalledWith(1,endpoint + '/' + draft.id,
    {action:'enrich',baseRevision:4,title:'City Lights II'})
  expect(state.message.value).toContain('still needs details')
  expect(state.editable.value).toBe(true)
  state.synopsis.value = 'A sequel.'
  axiosAuth.post.mockResolvedValueOnce({data:{...first,title:state.title.value,description:'A sequel.',revision:6}})
  axiosAuth.get.mockResolvedValueOnce({data:{rows:[]}})
  await state.enrich()
  expect(axiosAuth.post).toHaveBeenNthCalledWith(2,endpoint + '/' + draft.id,
    {action:'enrich',baseRevision:5,synopsis:'A sequel.'})
  expect(state.editable.value).toBe(false)
  expect(state.canCompare.value).toBe(true)
})

test('an incompatible or already redirected page cannot be used as a merge target',async () => {
  const state = await open(first)
  for (const patch of [{adult:'adult'},{kind:'BOOK'},{mergedInto:first.id}]) {
    await preview(state,{...second,...patch})
    state.confirmed.value = true
    await state.merge()
    expect(state.conflict.value).toBeTruthy()
  }
  expect(axiosAuth.post).not.toHaveBeenCalled()
})

test('a previous queue request cannot bring a completed page back after an edit', async () => {
  const state = await open(draft)
  let finish
  axiosAuth.get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const firstLoad = state.load()
  state.synopsis.value = first.description
  axiosAuth.post.mockResolvedValueOnce({data:first})
  axiosAuth.get.mockResolvedValueOnce({data:{rows:[second]}})
  await state.enrich()
  finish({data:{rows:[draft]}})
  await firstLoad
  expect(state.rows.value).toEqual([second])
  expect(state.work.value.workState).toBe('identified')
})

test.each(['personal_reconciliation_required','revision_conflict'])('conflict %s invalidates the confirmation',async code => {
  const state = await open(first)
  await preview(state)
  state.confirmed.value = true
  axiosAuth.post.mockRejectedValueOnce({response:{status:409,data:{code}}})
  await state.merge()
  expect(state.error.value).toContain(code === 'revision_conflict' ? 'Reopen' : 'same account')
  expect(state.target.value).toBeNull()
  expect(state.confirmed.value).toBe(false)
  await state.merge()
  expect(axiosAuth.post).toHaveBeenCalledTimes(1)
})

test('reading reviews keep the original synopsis, work route and progress confirmation',async () => {
  const book = {...draft,kind:'BOOK',snapshot:{description:'Original text'}}
  const state = await open(book)
  expect(state.synopsis.value).toBe('Original text')
  expect(await render(state)).toContain('href="/works/' + book.id + '"')
  await preview(state,{...second,kind:'BOOK'})
  expect(state.canMerge.value).toBe(false)
  state.synopsis.value = 'Revised text'
  expect(state.target.value).toBeNull()
  axiosAuth.post.mockResolvedValueOnce({data:{...book,workState:'identified'}})
  axiosAuth.get.mockResolvedValueOnce({data:{rows:[]}})
  await state.enrich()
  expect(axiosAuth.post).toHaveBeenCalledExactlyOnceWith(endpoint + '/' + book.id,
    {action:'enrich',baseRevision:4,synopsis:'Revised text'})
  expect(state.canCompare.value).toBe(false)
})
