<template>
  <article aria-label="OmniList work">
    <p v-if="loading" role="status">Loading reading edition…</p>
    <p v-else-if="error" role="status">{{ error }}</p>
    <template v-else-if="edition">
      <h1>{{ edition.title }}</h1>
      <p>{{ kinds[edition.kind] }}</p>
      <p v-if="edition.workState === 'details-under-review'" role="status">Details under review</p>
      <p v-if="description">{{ description }}</p>
      <p v-if="credits.length">{{ credits.map(credit => credit.role ? `${credit.name} (${credit.role})` : credit.name).join(', ') }}</p>
      <p v-if="edition.snapshot?.genres?.length">{{ edition.snapshot.genres.join(', ') }}</p>
      <template v-if="edition.externalRefs.length">
        <h2>Sources</h2>
        <ul>
          <li v-for="reference in edition.externalRefs" :key="reference.provider + ':' + reference.externalId">
            {{ reference.provider }} · {{ reference.externalId }}
          </li>
        </ul>
      </template>
      <a v-for="source in publicLinks" :key="source.url" :href="source.url" rel="noreferrer">{{ source.label }}</a>
      <form v-if="signedIn && !['GAME','VN','AVN'].includes(edition.kind)" @submit.prevent="saveTracking">
        <h2>My list</h2>
        <p v-if="resume"><a :href="resume.url" rel="noreferrer">Resume {{ resume.chapter || 'reading' }}</a></p>
        <label>Status
          <select v-model="personal.status" :disabled="saving">
            <option value="planning">Planning</option>
            <option :value="readingKind ? 'reading' : 'watching'">{{ readingKind ? 'Reading' : 'Watching' }}</option>
            <option value="completed">Completed</option>
            <option value="on-hold">On hold</option>
            <option value="dropped">Dropped</option>
            <option value="repeating">Repeating</option>
          </select>
        </label>
        <label>Rating <input v-model.number="personal.rating" type="number" min="0" max="10" step="0.1" :disabled="saving"></label>
        <label v-if="readingKind">Completed chapter <input v-model.trim="personal.completedChapter" maxlength="64" :disabled="saving"></label>
        <label v-if="readingKind">Resume chapter <input v-model.trim="personal.resumeChapter" maxlength="64" :disabled="saving"></label>
        <label v-else>Progress <input v-model.number="personal.progress" type="number" min="0" :disabled="saving"></label>
        <button type="submit" :disabled="saving">{{ binding ? 'Save list changes' : 'Add to my list' }}</button>
        <p v-if="trackingMessage" :role="trackingError ? 'alert' : 'status'">{{ trackingMessage }}</p>
      </form>
    </template>
  </article>
</template>

<script setup>
import {computed,ref,watch} from 'vue'
import useUser from '../composables/user'
import {axiosAuth} from '../axiosInterceptor'

const props = defineProps({id:{type:String,required:true}})
const kinds = {ANIME:'Anime',MANGA:'Manga',MANHWA:'Manhwa',MANHUA:'Manhua',WEBCOMIC:'Webcomic',BOOK:'Book',
  TV:'TV',MOVIE:'Movie',GAME:'Game',VN:'Visual novel',AVN:'Adult visual novel'}
const edition = ref(null), error = ref(''), loading = ref(true)
const signedIn = computed(() => Boolean(useUser().getUser().value.user?._id))
const readingKind = computed(() => ['MANGA','MANHWA','MANHUA','WEBCOMIC'].includes(edition.value?.kind))
const binding = ref(null), resume = ref(null), saving = ref(false), trackingMessage = ref(''), trackingError = ref(false)
const emptyPersonal = () => ({status:'planning',rating:null,progress:null,completedChapter:null,resumeChapter:null})
const personal = ref(emptyPersonal())
const description = computed(() => edition.value?.snapshot?.description ?? edition.value?.publication?.editionDetails?.description)
const credits = computed(() => edition.value?.snapshot?.creators ?? edition.value?.publication?.editionDetails?.creatorCredits ?? [])
const publicLinks = computed(() => [...(edition.value?.publication?.references ?? []),...(edition.value?.publication?.officialSources ?? [])].filter(source => {
  try { return new URL(source.url).protocol === 'https:' } catch { return false }
}))

watch([() => edition.value?.id, signedIn], async ([id, owner], _, onCleanup) => {
  const request = new AbortController()
  onCleanup(() => request.abort())
  binding.value = null
  resume.value = null
  personal.value = emptyPersonal()
  trackingMessage.value = ''
  saving.value = false
  trackingError.value = false
  if (!id || !owner || ['GAME','VN','AVN'].includes(edition.value.kind)) return
  saving.value = true
  try {
    const {data} = await axiosAuth.get('/api/work-tracking/' + id, {signal:request.signal})
    binding.value = data.binding
    if (data.resume?.url?.startsWith('https://')) resume.value = data.resume
    if (data.binding) personal.value = {...data.binding.tracking}
  } catch (failure) {
    if (!request.signal.aborted) {
      trackingError.value = true
      trackingMessage.value = failure.response?.data?.message ?? 'Unable to read your list.'
    }
  } finally {
    if (!request.signal.aborted) saving.value = false
  }
})

async function saveTracking() {
  const {id} = edition.value
  const {status,rating,progress,completedChapter,resumeChapter} = personal.value
  const patch = {status, rating:rating === '' ? null : rating,
    ...(readingKind.value ? {completedChapter:completedChapter || null,resumeChapter:resumeChapter || null} :
      {progress:progress === '' ? null : progress})}
  saving.value = true
  trackingError.value = false
  trackingMessage.value = ''
  try {
    const {data} = await axiosAuth.put('/api/work-tracking/' + id, {baseRevision:binding.value?.trackingRevision ?? 0,patch})
    if (edition.value?.id !== id) return
    binding.value = data.binding
    personal.value = {...data.binding.tracking}
    if (resume.value && resume.value.chapter !== data.binding.tracking.resumeChapter) resume.value = null
    trackingMessage.value = 'Saved to your list.'
  } catch (failure) {
    trackingError.value = true
    trackingMessage.value = failure.response?.data?.message ?? 'Unable to save to your list.'
  } finally {
    saving.value = false
  }
}

watch(() => props.id, async (id, _, onCleanup) => {
  const request = new AbortController()
  onCleanup(() => request.abort())
  edition.value = null
  error.value = ''
  loading.value = true
  try {
    const reply = await fetch('/api/catalog/works/' + encodeURIComponent(id),{credentials:'omit',signal:request.signal})
    if (reply.status === 404) error.value = 'Reading edition not found.'
    else if (!reply.ok) throw new Error('Catalog unavailable')
    else {
      const result = await reply.json()
      if ((result.id !== id && result.redirectedFrom !== id) || !Object.hasOwn(kinds,result.kind) || result.provisional) error.value = 'Work not found.'
      else edition.value = result
    }
  } catch {
    if (!request.signal.aborted) error.value = 'The reading catalog is temporarily unavailable.'
  } finally {
    if (!request.signal.aborted) loading.value = false
  }
},{immediate:true})
</script>

<style scoped>
article { max-width: 50rem; margin: 0 auto; padding: 1.5rem; }
article a { display: block; margin-block: .5rem; }
</style>
