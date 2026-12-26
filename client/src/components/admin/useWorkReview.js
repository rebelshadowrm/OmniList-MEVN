import {computed,ref,watch} from 'vue'
import {mediaPathForId} from '../../utils/mediaLinks.js'
import {axiosAuth} from '../../axiosInterceptor'

const endpoint = '/api/admin/work-review'
const validId = id => typeof id === 'string' && /^[a-f\d]{24}$/i.test(id)
export const isGame = work => ['GAME','VN','AVN'].includes(work?.kind)
export const pagePath = work => mediaPathForId(work.kind, work.mergedInto || work.id)
const description = work => isGame(work) ? work.description ?? '' :
  work.snapshot?.description ?? work.publication?.editionDetails?.description ?? ''

export function useWorkReview() {
  let queueRun = 0
  const rows = ref([]), next = ref(null), queueError = ref(''), loading = ref(false)
  const work = ref(null), lookupId = ref(''), title = ref(''), synopsis = ref('')
  const targetId = ref(''), target = ref(null), confirmed = ref(false)
  const busy = ref(false), error = ref(''), message = ref(''), stale = ref(false)
  const editable = computed(() => work.value && !work.value.mergedInto &&
    work.value.workState === 'details-under-review')
  const canCompare = computed(() => editable.value || (isGame(work.value) && !work.value.mergedInto))
  const changed = computed(() => editable.value && (title.value !== work.value.title ||
    synopsis.value !== description(work.value)))
  const canSave = computed(() => {
    if (!editable.value || stale.value) return false
    if (!isGame(work.value)) return Boolean(synopsis.value)
    return Boolean(changed.value && (title.value || !work.value.title) &&
      (synopsis.value || !description(work.value)))
  })
  const conflict = computed(() => {
    if (!target.value) return ''
    if (target.value.mergedInto) return 'That ID already redirects. Compare its current page instead.'
    if (work.value.kind !== target.value.kind) return 'These entries have different media types.'
    if (isGame(work.value) && work.value.adult !== target.value.adult) {
      return 'Check the different content classifications on the game pages before merging.'
    }
    return ''
  })
  const canMerge = computed(() => canCompare.value && !changed.value && !stale.value && !conflict.value &&
    confirmed.value && target.value?.id === targetId.value.toLowerCase() && work.value.id !== target.value.id)

  function clearPreview() {
    target.value = null
    confirmed.value = false
  }
  watch([targetId,title,synopsis],clearPreview,{flush:'sync'})

  async function load(after) {
    const run = ++queueRun
    loading.value = true
    queueError.value = ''
    try {
      const {data} = await axiosAuth.get(endpoint,{params:{after}})
      if (run !== queueRun) return
      rows.value = after ? [...rows.value,...data.rows] : data.rows
      next.value = data.next
    } catch {
      if (run === queueRun) queueError.value = 'Unable to load the review queue. You can still open an entry by ID.'
    } finally { if (run === queueRun) loading.value = false }
  }

  async function request(operation) {
    if (busy.value) return
    busy.value = true
    error.value = ''
    message.value = ''
    try { await operation() }
    catch (failure) {
      const {code,message:reason} = failure.response?.data ?? {}
      if (failure.response?.status === 409) {
        clearPreview()
        stale.value = ['revision_conflict','concurrent_change'].includes(code)
      }
      if (stale.value) error.value = 'An entry changed. Reopen the entry and review the latest details before saving.'
      else if (code === 'personal_reconciliation_required') {
        error.value = reason || 'The same account may track both entries. Keep them separate until the conflicting records are resolved.'
      } else error.value = reason || 'Unable to open or update this review.'
    } finally { busy.value = false }
  }

  function select(data) {
    work.value = data
    lookupId.value = data.id
    title.value = data.title
    synopsis.value = description(data)
    targetId.value = ''
    clearPreview()
    stale.value = false
  }

  function open(id) {
    return request(async () => {
      if (!validId(id)) { error.value = 'Enter a 24-character OmniList ID.'; return }
      work.value = null
      stale.value = false
      clearPreview()
      select((await axiosAuth.get(endpoint + '/' + id.toLowerCase())).data)
    })
  }

  async function decide(patch) {
    const {id,revision} = work.value
    const {data} = await axiosAuth.post(endpoint + '/' + id,{baseRevision:revision,...patch})
    select(data)
    // A slow queue refresh must neither block the selected entry nor restore an older queue.
    void load()
  }

  function enrich() {
    if (!canSave.value) return
    return request(async () => {
      const patch = {action:'enrich'}
      if (isGame(work.value) && title.value !== work.value.title) patch.title = title.value
      if (!isGame(work.value) || synopsis.value !== description(work.value)) patch.synopsis = synopsis.value
      await decide(patch)
      message.value = editable.value ? 'Changes saved. This entry still needs details.' : 'Details saved.'
    })
  }

  function compare() {
    if (!canCompare.value || stale.value || changed.value) return
    return request(async () => {
      clearPreview()
      const id = targetId.value.toLowerCase()
      if (!validId(id) || id === work.value.id) { error.value = 'Enter a different OmniList ID to compare.'; return }
      const {data} = await axiosAuth.get(endpoint + '/' + id)
      if (targetId.value.toLowerCase() === id) target.value = data
    })
  }

  function merge() {
    if (!canMerge.value) return
    // Use the exact revisions shown together. A newer page needs a new comparison.
    return request(() => decide({action:'merge',targetId:target.value.id,
      ...(isGame(work.value) && {reviewHash:work.value.reviewHash,targetReviewHash:target.value.reviewHash}),
      targetRevision:target.value.revision,compatibleProgress:true}))
  }

  return {rows,next,queueError,loading,work,lookupId,title,synopsis,targetId,target,confirmed,
    busy,error,message,stale,editable,canCompare,changed,canSave,conflict,canMerge,
    load,open,enrich,compare,merge}
}
