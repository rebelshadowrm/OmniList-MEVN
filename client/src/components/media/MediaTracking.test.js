import {afterEach, beforeEach, expect, test, vi} from 'vitest'
import {effectScope, nextTick} from 'vue'
import {useMediaTracking} from './useMediaTracking'
import useUser from '../../composables/user'
import {axiosAuth} from '../../axiosInterceptor'
import MediaBrowseView from './MediaBrowseView.vue'

vi.mock('../../axiosInterceptor', () => ({axiosAuth:{get:vi.fn(),post:vi.fn(),put:vi.fn(),delete:vi.fn()}}))
const user = {_id:'a'.repeat(24)}
const workId = 'b'.repeat(24)
const path = '/api/work-tracking/'+workId
const saved = {mediaId:workId, trackingId:'c'.repeat(24),trackingRevision:5,tracking:{status:'reading',progress:96,rating:7.5}}
let scope
beforeEach(()=>{
  useUser().setUser(user)
  scope=effectScope()
})
afterEach(()=>{
  scope.stop()
  useUser().setUser(null)
  vi.resetAllMocks()
})
function mount(edition) {
  return scope.run(()=>useMediaTracking({edition}))
}

test('saved titles edit one account row and send only the fields actually changed',async()=>{
  axiosAuth.get.mockResolvedValueOnce({data:{ownerId:user._id,binding:saved}})
  const form=mount({workId,mediaType:'MANGA'})
  await nextTick()
  expect(axiosAuth.get).toHaveBeenCalledWith(path,{params:{summary:1}})
  expect(form.draft.value).toEqual({status:'reading',rating:7.5,progress:96})
  form.draft.value.rating=9
  axiosAuth.put.mockResolvedValueOnce({data:{binding:{...saved,trackingRevision:6,tracking:{...saved.tracking,rating:9}}}})
  await form.save()
  expect(axiosAuth.put).toHaveBeenCalledWith(path,{baseRevision:5,patch:{rating:9}},
    {headers:{'X-OmniList-Owner':user._id}})
  expect(form.dirty.value).toBe(false)
  axiosAuth.delete.mockResolvedValueOnce({status:204})
  await form.remove()
  expect(axiosAuth.delete.mock.calls[0][1].data).toEqual({baseRevision:6})
  expect(form.entry.value).toBeNull()
})

test('a connector page uses the returned binding without another full account request',async()=>{
  axiosAuth.get.mockResolvedValueOnce({data:null})
  const form=mount({id:42,mediaType:'ANIME',title:{english:'Series'}})
  await vi.waitFor(()=>expect(form.loading.value).toBe(false))
  axiosAuth.post.mockResolvedValueOnce({data:{binding:saved}})
  await form.save()
  expect(axiosAuth.post.mock.calls[0][1]).toMatchObject({mediaType:'ANIME',status:'planning',user:user._id})
  expect(form.workId.value).toBe(workId)
  expect(axiosAuth.get).toHaveBeenCalledTimes(1)
  expect(axiosAuth.put).not.toHaveBeenCalled()
})

test('an account mismatch never displays another owner’s personal fields or enables editing',async()=>{
  axiosAuth.get.mockResolvedValueOnce({data:{ownerId:'other',binding:saved}})
  const form=mount({workId,mediaType:'BOOK'})
  await nextTick()
  expect(form.loadError.value).toBe(true)
  expect(form.entry.value).toBeNull()
  await form.save()
  expect(axiosAuth.put).not.toHaveBeenCalled()
})

test('catalog card edits and removal use the canonical revision and preserve fractional reader progress',async()=>{
  const item={id:'17',workId}, listItem={_id:saved.trackingId,catalogEntityId:workId,status:'reading',progress:96.5}
  const store={removeItem:vi.fn()}
  const view={...MediaBrowseView.methods,currentUser:()=>user,owner:user._id,listItemFor:()=>listItem,
    setLibraryItem:vi.fn(),media:{type:'MANGA'},libraryStore:()=>store}
  axiosAuth.get.mockResolvedValue({data:{ownerId:user._id,binding:saved}})
  axiosAuth.put.mockResolvedValue({data:{binding:saved}})
  await view.updateListEntry(item,{progress:96.5,status:'on-hold'})
  expect(axiosAuth.put.mock.calls[0][1].patch).toEqual({status:'on-hold'})
  await view.updateListEntry(item,{progress:97.5,status:'reading'})
  expect(axiosAuth.put.mock.calls[1][1].patch.progress).toBe(97.5)
  axiosAuth.delete.mockResolvedValueOnce({status:204})
  await view.removeFromList(item)
  expect(axiosAuth.delete).toHaveBeenCalledWith(path,{data:{baseRevision:5},headers:{'X-OmniList-Owner':user._id}})
  expect(store.removeItem).toHaveBeenCalledWith('work:'+workId)
})
