<template>
  <article aria-label="OmniList work">
    <p v-if="loading" role="status">Loading reading edition…</p>
    <p v-else-if="error" role="status">{{ error }}</p>
    <template v-else-if="edition">
      <h1>{{ edition.title }}</h1>
      <img v-if="edition.snapshot?.bannerImage?.startsWith('/api/catalog/artwork/')" class="work-banner"
           :src="edition.snapshot.bannerImage" alt="">
      <img v-if="edition.snapshot?.coverImage?.large?.startsWith('/api/catalog/artwork/')" class="work-cover"
           :src="edition.snapshot.coverImage.large" :alt="edition.title">
      <p>{{ kinds[edition.kind] }}</p>
      <p v-if="edition.workState === 'details-under-review'" role="status">Details under review</p>
      <p v-if="description">{{ description }}</p>
      <p v-if="credits.length">{{ credits.map(credit => credit.role ? `${credit.name} (${credit.role})` : credit.name).join(', ') }}</p>
      <p v-if="edition.snapshot?.genres?.length">{{ edition.snapshot.genres.join(', ') }}</p>
      <p v-if="edition.snapshot?.status">{{ edition.snapshot.status }}</p>
      <p v-if="edition.snapshot?.averageScore != null">Score {{ edition.snapshot.averageScore }} / 100</p>
      <p v-if="edition.snapshot?.chapters">{{ edition.snapshot.chapters }} chapters</p>
      <button v-if="signedIn && binding && canRefresh" type="button" :disabled="refreshing"
              @click="refreshDetail">{{ refreshing ? 'Refreshing…' : 'Refresh page details' }}</button>
      <small v-if="refreshNote" role="status">{{ refreshNote }}</small>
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
        <section v-if="hasPlaces && binding" aria-label="Saved reading places">
          <button type="button" :disabled="saving || loadingPlaces" :aria-expanded="showPlaces" @click="togglePlaces">
            {{ showPlaces ? 'Hide saved places' : 'Saved places' }}
          </button>
          <template v-if="showPlaces">
            <p>Choosing a place changes where you resume. Your completed chapter stays the same.</p>
            <p v-if="edited">Save your list edits before choosing a place.</p>
            <ol class="places">
              <li v-for="entry of places" :key="entry.sourceKey + entry.eventKey">
                <a :href="entry.resumeUrl" rel="noreferrer">{{ entry.resumeChapter ? 'Chapter ' + entry.resumeChapter : 'Saved page' }} · {{ entry.host }}</a>
                <time :datetime="entry.observedAt">{{ new Date(entry.observedAt).toLocaleString() }}</time>
                <span v-if="entry.resumeUrl === resume?.url && entry.resumeChapter === resume?.chapter">Current resume</span>
                <button v-else type="button" :disabled="saving || loadingPlaces || edited" @click="choosePlace(entry)">Choose resume</button>
              </li>
            </ol>
            <p v-if="loadingPlaces" role="status">Loading places…</p>
            <button v-else-if="next" type="button" :disabled="saving" @click="loadPlaces(next)">Earlier places</button>
          </template>
        </section>
        <section v-if="review" aria-labelledby="edition-review">
          <h3 id="edition-review">Review edition</h3>
          <p v-if="review.reason === 'duplicate-tracking'">You already track the matching edition. Both entries keep their own progress. Review both entries in your list before combining them.</p>
          <p v-else-if="!review.choices.length">More evidence is needed to identify this edition. Your place is saved.</p>
          <template v-else>
            <p>Choose the edition you read. Your saved progress and rating will follow it.</p>
            <button v-for="(choice, index) in review.choices" :key="choice.choiceId" type="button"
                    class="edition-choice" :disabled="saving || edited" @click="chooseEdition(choice.choiceId)">
              {{ index + 1 }}. {{ choice.evidence.title }}
              · {{ choice.evidence.format || choice.evidence.kind }}
              <span v-for="credit in choice.evidence.creators" :key="credit.name + credit.role">
                · {{ credit.name }} {{ credit.role }}
              </span>
              <small v-if="choice.evidence.aliases?.length">{{ choice.evidence.aliases.join(', ') }}</small>
              <small v-if="choice.evidence.synopsis">{{ choice.evidence.synopsis }}</small>
            </button>
          </template>
        </section>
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
import {useRouter} from 'vue-router'
import useUser from '../composables/user'
import {axiosAuth} from '../axiosInterceptor'

const props = defineProps({id:{type:String,required:true}})
const kinds = {ANIME:'Anime',MANGA:'Manga',MANHWA:'Manhwa',MANHUA:'Manhua',WEBCOMIC:'Webcomic',BOOK:'Book',
  TV:'TV',MOVIE:'Movie',GAME:'Game',VN:'Visual novel',AVN:'Adult visual novel'}
const edition = ref(null), error = ref(''), loading = ref(true)
const refreshing = ref(false), refreshNote = ref('')
const canRefresh = computed(() => edition.value?.externalRefs?.some(row =>
  ['KITSU','MANGAUPDATES','ANILIST','TMDB','OPENLIBRARY'].includes(row.provider)))
const signedIn = computed(() => useUser().getUser().value.user?._id)
const readingKind = computed(() => ['MANGA','MANHWA','MANHUA','WEBCOMIC'].includes(edition.value?.kind))
const router = useRouter()
const review = ref(null)
const binding = ref(null), resume = ref(null), saving = ref(false), trackingMessage = ref(''), trackingError = ref(false)
const emptyPersonal = () => ({status:'planning',rating:null,progress:null,completedChapter:null,resumeChapter:null})
const personal = ref(emptyPersonal())
const hasPlaces = ref(false), showPlaces = ref(false), places = ref([]), next = ref(null), loadingPlaces = ref(false)
const edited = computed(() => binding.value && Object.keys(emptyPersonal()).some(field =>
  (personal.value[field] ?? null) !== (binding.value.tracking[field] ?? null)))
let visit = 0
const current = (token, owner) => token === visit && owner === signedIn.value
function resetPlaces() {
  showPlaces.value = false
  places.value = []
  next.value = null
}
async function refreshDetail() {
  const token = visit, owner = signedIn.value, id = edition.value?.id
  if (!owner || !binding.value || refreshing.value || !id) return
  refreshing.value = true
  try {
    const {data} = await axiosAuth.post('/api/catalog/works/' + id + '/refresh')
    if (!current(token,owner) || data.id !== id || id !== edition.value?.id) return
    edition.value.snapshot = data.snapshot
    refreshNote.value = 'Page details saved.'
  } catch {
    if (current(token,owner)) refreshNote.value = 'Refresh unavailable. Showing the last saved details.'
  } finally {
    refreshing.value = false
  }
}
function acceptTracking(data, owner) {
  if (data.ownerId !== owner) throw new Error('Sign-in changed.')
  binding.value = data.binding
  review.value = data.editionReview ?? null
  hasPlaces.value = data.hasReadingSources === true
  resume.value = data.resume?.url?.startsWith('https://') ? data.resume : null
  personal.value = data.binding ? {...data.binding.tracking} : emptyPersonal()
}
async function togglePlaces() {
  if (showPlaces.value) return resetPlaces()
  showPlaces.value = true
  await loadPlaces()
}
async function loadPlaces(after) {
  const token = visit, owner = signedIn.value
  const {trackingId,trackingRevision,mediaId} = binding.value
  loadingPlaces.value = true
  try {
    const {data} = await axiosAuth.get('/api/work-tracking/' + mediaId + '/positions',{params:{after}})
    if (!current(token,owner) || !showPlaces.value) return
    if (data.ownerId !== owner || data.trackingId !== trackingId || data.mediaId !== mediaId ||
        data.trackingRevision !== trackingRevision || binding.value?.trackingRevision !== trackingRevision) throw new Error()
    const page = data.entries.map(entry => {
      const url = new URL(entry.resumeUrl)
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error()
      return {...entry,host:url.host}
    })
    places.value.push(...page)
    next.value = data.next
  } catch {
    if (!current(token,owner)) return
    resetPlaces()
    trackingError.value = true
    trackingMessage.value = 'Unable to verify these places. Reload to check your latest progress.'
  } finally {
    if (current(token,owner)) loadingPlaces.value = false
  }
}
async function choosePlace(entry) {
  if (saving.value || loadingPlaces.value || edited.value) return
  const token = visit, owner = signedIn.value
  const {trackingId,trackingRevision,mediaId} = binding.value
  const path = '/api/work-tracking/' + mediaId
  saving.value = true
  trackingError.value = false
  trackingMessage.value = ''
  try {
    const {data:receipt} = await axiosAuth.post(path + '/resume', {
      trackingId,baseTrackingRevision:trackingRevision,baseSourceRevision:entry.sourceRevision,
      sourceKey:entry.sourceKey,eventKey:entry.eventKey,
    },{headers:{'Idempotency-Key':crypto.randomUUID(),'X-OmniList-Owner':owner}})
    if (!current(token,owner)) return
    const {data} = await axiosAuth.get(path,{params:{ownerProof:1}})
    if (!current(token,owner)) return
    if (data.binding?.trackingId !== trackingId || data.binding.trackingRevision !== receipt.binding.trackingRevision ||
        data.resume?.url !== entry.resumeUrl || data.resume.chapter !== entry.resumeChapter) throw new Error()
    acceptTracking(data,owner)
    resetPlaces()
    trackingMessage.value = 'Resume place verified in your account.'
  } catch {
    if (!current(token,owner)) return
    trackingError.value = true
    trackingMessage.value = 'Could not verify your choice. Reload to check the saved place before retrying.'
  } finally {
    if (current(token,owner)) saving.value = false
  }
}
const description = computed(() => edition.value?.snapshot?.description ?? edition.value?.publication?.editionDetails?.description)
const credits = computed(() => edition.value?.snapshot?.creators ?? edition.value?.publication?.editionDetails?.creatorCredits ?? [])
const publicLinks = computed(() => [...(edition.value?.publication?.references ?? []),...(edition.value?.publication?.officialSources ?? [])].filter(source => {
  try { return new URL(source.url).protocol === 'https:' } catch { return false }
}))

watch([() => edition.value?.id, signedIn], async ([id, owner], _, onCleanup) => {
  const request = new AbortController()
  visit++
  onCleanup(() => { visit++; request.abort() })
  resetPlaces()
  loadingPlaces.value = false
  hasPlaces.value = false
  binding.value = null
  review.value = null
  resume.value = null
  personal.value = emptyPersonal()
  trackingMessage.value = ''
  saving.value = false
  trackingError.value = false
  if (!id || !owner || ['GAME','VN','AVN'].includes(edition.value.kind)) return
  saving.value = true
  try {
    const {data} = await axiosAuth.get('/api/work-tracking/' + id, {params:{ownerProof:1},signal:request.signal})
    if (request.signal.aborted) return
    acceptTracking(data,owner)
  } catch (failure) {
    if (!request.signal.aborted) {
      trackingError.value = true
      trackingMessage.value = failure.response?.data?.message ?? 'Unable to read your list.'
    }
  } finally {
    if (!request.signal.aborted) saving.value = false
  }
})

async function chooseEdition(choiceId) {
  if (saving.value || edited.value || !review.value || !binding.value) return
  const token = visit, owner = signedIn.value
  const {batchId,sourceKey,evidenceRevision} = review.value
  const {mediaId,mediaRevision,trackingRevision} = binding.value
  saving.value = true
  trackingMessage.value = ''
  try {
    const {data} = await axiosAuth.post('/api/work-tracking/' + mediaId + '/review', {
      batchId,sourceKey,choiceId,mediaRevision,trackingRevision,baseEvidenceRevision:evidenceRevision,
    },{headers:{'X-OmniList-Owner':owner}})
    if (current(token,owner)) await router.replace('/works/' + data.binding.mediaId)
  } catch (failure) {
    if (!current(token,owner)) return
    trackingError.value = true
    trackingMessage.value = failure.response?.data?.code === 'duplicate_tracking'
      ? 'You already track that edition. Both entries and their progress are unchanged.'
      : 'Could not apply this choice. Reload to review the latest progress and editions.'
  } finally {
    if (current(token,owner)) saving.value = false
  }
}

async function saveTracking() {
  if (saving.value) return
  const token = visit, owner = signedIn.value
  const {id} = edition.value
  const {status,rating,progress,completedChapter,resumeChapter} = personal.value
  const patch = {status, rating:rating === '' ? null : rating,
    ...(readingKind.value ? {completedChapter:completedChapter || null,resumeChapter:resumeChapter || null} :
      {progress:progress === '' ? null : progress})}
  saving.value = true
  trackingError.value = false
  trackingMessage.value = ''
  try {
    const {data} = await axiosAuth.put('/api/work-tracking/' + id, {baseRevision:binding.value?.trackingRevision ?? 0,patch},
      {headers:{'X-OmniList-Owner':owner}})
    if (!current(token,owner)) return
    resetPlaces()
    binding.value = data.binding
    personal.value = {...data.binding.tracking}
    if (resume.value && resume.value.chapter !== data.binding.tracking.resumeChapter) resume.value = null
    trackingMessage.value = 'Saved to your list.'
  } catch (failure) {
    if (!current(token,owner)) return
    trackingError.value = true
    trackingMessage.value = failure.response?.data?.message ?? 'Unable to save to your list.'
  } finally {
    if (current(token,owner)) saving.value = false
  }
}

watch(() => props.id, async (id, _, onCleanup) => {
  const request = new AbortController()
  onCleanup(() => request.abort())
  edition.value = null
  refreshNote.value = ''
  error.value = ''
  loading.value = true
  try {
    const reply = await fetch('/api/catalog/works/' + encodeURIComponent(id) + '?detail=full',{credentials:'omit',signal:request.signal})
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
.work-banner { max-height: 15rem; width: 100%; object-fit: cover; }
.work-cover { max-width: min(100%, 14rem); max-height: 21rem; object-fit: contain; }
.edition-choice { display: block; width: 100%; height: auto; white-space: normal; text-align: left; margin-block: .5rem; padding: .75rem; }
.edition-choice small { display: block; }
.places { padding-inline-start: 1.25rem; }
.places li { margin-block: 1rem; }
.places time { display: block; margin-block-end: .35rem; }
form label { display: block; margin-block: .75rem; }
form :is(select, input, button) { max-width: 100%; box-sizing: border-box; }
form button { height: auto; padding: .6rem .9rem; white-space: normal; }
article { box-sizing: border-box; overflow-wrap: anywhere; max-width: 50rem; margin: 0 auto; padding: 1.5rem; }
article a { display: block; margin-block: .5rem; }
</style>
