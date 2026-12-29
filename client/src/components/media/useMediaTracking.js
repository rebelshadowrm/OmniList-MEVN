import {computed,ref,watch,onScopeDispose} from 'vue'
import useUser from '../../composables/user'
import {axiosAuth} from '../../axiosInterceptor'
import MediaListService from '../../services/MediaListService'
import {mediaConfig} from '../../config/mediaTypes'
import {buildLibraryEntryPayload} from '../../utils/libraryPayload'

export function useMediaTracking(props) {
  const owner = computed(() => useUser().getUser().value.user?._id)
  const media = computed(() => mediaConfig(props.edition.mediaType))
  const binding = ref(null), legacy = ref(null), workId = ref(null)
  const entry = computed(() => binding.value?.tracking ?? legacy.value)
  const total = computed(() => [entry.value?.progressTotal,props.edition.progressTotal].find(value=>value>0))
  const draft = ref({}), loading = ref(false), saving = ref(false), loadError = ref(false)
  const message = ref(''), error = ref(false)
  const personal = computed(() => ({
    status: entry.value?.status ?? 'planning',
    progress: entry.value?.progress >= 0 ? entry.value.progress ?? 0 : 0,
    rating: entry.value?.rating >= 0 ? entry.value.rating ?? '' : '',
  }))
  const patch = computed(() => Object.fromEntries(Object.entries(draft.value)
    .filter(([field,value])=>value !== personal.value[field])
    .map(([field,value])=>[field,value === '' ? null : value])))
  const dirty = computed(() => Object.keys(patch.value).length > 0)
  function reset() {
    draft.value={...personal.value}
    message.value=''
    error.value=false
  }
  function statusChanged() {
    if (draft.value.status==='completed' && total.value && media.value.type!=='MOVIE') {
      draft.value.progress=total.value
    }
  }
  let visit=0
  onScopeDispose(()=>{visit++})
  function fail(failure,read=false) {
    error.value=true
    loadError.value=read || failure?.response?.status===409
    message.value=loadError.value ? 'Check your latest list entry before editing.' : 'Unable to save. Try again.'
  }
  async function load() {
    const token=++visit
    const id=owner.value
    binding.value=null
    legacy.value=null
    workId.value=props.edition.workId
    saving.value=false
    loading.value=false
    loadError.value=false
    reset()
    if (!id) return
    loading.value=true
    try {
      if (workId.value) {
        const {data}=await axiosAuth.get('/api/work-tracking/'+workId.value,{params:{summary:1}})
        if (visit!==token || id!==owner.value) return
        if (data.ownerId!==id) throw new Error('Account changed')
        binding.value=data.binding
      } else {
        const item=await MediaListService.getUserMediaListItem(id,media.value.type,
          String(props.edition.entityRef?.externalId ?? props.edition.id))
        if (visit!==token || id!==owner.value) return
        legacy.value=item
      }
      reset()
    } catch (failure) {
      if (token===visit) fail(failure,true)
    } finally { if(token===visit)loading.value=false }
  }
  watch([owner,()=>props.edition],load,{immediate:true})

  async function save() {
    if (loading.value||saving.value||loadError.value||draft.value.status==='remove') return
    const token=visit, id=owner.value
    saving.value=true
    error.value=false
    message.value=''
    try {
      const changes=patch.value
      const existing=legacy.value
      if (!workId.value) {
        // A connector-only title acquires its permanent OmniList ID on first add.
        const payload=buildLibraryEntryPayload({userId:id,mediaType:media.value.type,catalogItem:props.edition})
        const {data}=await axiosAuth.post('/api/media-list/',{...payload,status:'planning',rating:-1},
          {headers:{'X-OmniList-Owner':id}})
        if (token!==visit || owner.value!==id) return
        if (!data.binding || (existing && data.binding.trackingId!==existing._id)) throw new Error('Entry changed')
        workId.value=data.binding.mediaId
        binding.value=data.binding
        legacy.value=null
      }
      if (!binding.value || Object.keys(changes).length) {
        const {data}=await axiosAuth.put('/api/work-tracking/'+workId.value,{
          baseRevision:binding.value?.trackingRevision ?? 0,patch:binding.value ? changes : {status:'planning',progress:0},
        },{headers:{'X-OmniList-Owner':id}})
        if (token!==visit || owner.value!==id) return
        binding.value=data.binding
      }
      reset()
      message.value='Saved'
    } catch (failure) {
      if(token===visit) fail(failure)
    } finally { if(token===visit)saving.value=false }
  }
  async function remove() {
    if (saving.value || !entry.value) return
    const token=visit
    saving.value=true
    try {
      const headers={'X-OmniList-Owner':owner.value}
      if (binding.value) await axiosAuth.delete('/api/work-tracking/'+workId.value,{
        data:{baseRevision:binding.value.trackingRevision},headers})
      else await axiosAuth.delete('/api/media-list/'+legacy.value._id,{headers})
      if(token!==visit)return
      binding.value=null
      legacy.value=null
      reset()
    } catch(failure) {
      if(token===visit)fail(failure)
    } finally { if(token===visit)saving.value=false }
  }
  return {workId,owner,media,entry,total,draft,loading,saving,loadError,message,error,dirty,reset,statusChanged,load,save,remove}
}
