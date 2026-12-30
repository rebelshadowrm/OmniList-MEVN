<template>
  <section class="work-review" aria-labelledby="work-review-title">
    <h2 id="work-review-title">Saved work review</h2>
    <details>
      <summary>Incomplete comics</summary>
      <p>Check saved covers and synopses, including titles already matched to a source.</p>
      <button type="button" :disabled="scanning || busy" @click="scanComics()">
        {{ scanning ? 'Checking…' : 'Check comics' }}
      </button>
      <p v-if="checked" role="status">{{ checked }} checked · {{ issues.length }} missing details</p>
      <p v-if="scanError" role="alert">{{ scanError }}</p>
      <ul>
        <li v-for="row in issues" :key="row.id">
          <button type="button" :disabled="busy" @click="open(row.id)">{{ row.title }}</button>
          · Missing {{ row.readingMetadata.missing.join(' and ') }}
          <button v-if="row.providers.length" type="button" :disabled="scanning || row.pending || row.queued"
                  @click="repair(row)">{{ row.queued ? 'Queued' : 'Retry linked sources' }}</button>
          <span v-else> · No linked connector available</span>
        </li>
      </ul>
      <button v-if="cursor" type="button" :disabled="scanning || busy" @click="scanComics(cursor)">Check more</button>
    </details>
    <form class="lookup" @submit.prevent="open(lookupId)">
      <label>OmniList ID
        <input v-model.trim="lookupId" required pattern="[a-fA-F0-9]{24}" maxlength="24" :disabled="busy">
      </label>
      <button type="submit" :disabled="busy">Open entry</button>
    </form>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="message" role="status">{{ message }}</p>

    <section v-if="work" aria-labelledby="review-entry">
      <h3 id="review-entry">{{ work.title }}</h3>
      <p>{{ work.kind }} · OmniList <code>{{ work.id }}</code></p>
      <RouterLink :to="pagePath(work)">{{ work.mergedInto ? 'Open retained page' : 'Open entry' }}</RouterLink>
      <p v-if="work.mergedInto" role="status">This ID now points to {{ work.mergedInto }}.</p>
      <template v-else>
        <p v-if="work.aliases?.length">Also known as {{ work.aliases.map(alias => alias.title).join(', ') }}</p>
        <button v-if="stale" type="button" :disabled="busy" @click="open(work.id)">Reopen entry</button>
        <form v-if="editable" @submit.prevent="enrich">
          <h4>Fill in details</h4>
          <p v-if="work.missing?.length">Still needed · {{ work.missing.map(field => field === 'description' ? 'synopsis' : field).join(', ') }}</p>
          <label v-if="isGame(work)">Title
            <input v-model.trim="title" maxlength="500" :disabled="busy || stale">
          </label>
          <label>Synopsis
            <textarea v-model.trim="synopsis" rows="4" maxlength="4000" :required="!isGame(work)" :disabled="busy || stale"></textarea>
          </label>
          <button type="submit" :disabled="busy || !canSave">Save details</button>
        </form>
        <p v-else-if="work.readingMetadata?.missing.length">Missing {{ work.readingMetadata.missing.join(' and ') }}</p>
        <p v-else>Catalog details complete.</p>

        <section v-if="canCompare" aria-labelledby="review-duplicate">
          <h4 id="review-duplicate">Check for a duplicate</h4>
          <p>Use this only when two IDs describe the same work. The ID you enter below will be kept.</p>
          <p v-if="changed">Save your changes or reopen this entry before comparing pages.</p>
          <form class="lookup" @submit.prevent="compare">
            <label>OmniList ID to keep
              <input v-model.trim="targetId" required pattern="[a-fA-F0-9]{24}" maxlength="24" :disabled="busy || stale || changed">
            </label>
            <button type="submit" :disabled="busy || stale || changed">Compare entries</button>
          </form>
          <template v-if="target">
            <div class="comparison">
              <article v-for="(entry,index) in [work,target]" :key="entry.id">
                <h5>{{ index === 0 ? 'Redirect this entry' : 'Keep this entry' }}</h5>
                <RouterLink :to="pagePath(entry)">{{ entry.title }}</RouterLink>
                <p>OmniList <code>{{ entry.id }}</code> · Revision {{ entry.revision }}</p>
                <p v-if="entry.mergedInto">Points to {{ entry.mergedInto }}</p>
                <p>{{ [entry.kind,entry.adult,entry.developer].filter(Boolean).join(' · ') }}</p>
                <p>{{ entry.workState === 'identified' && !entry.readingMetadata?.missing.length ? 'Details complete' : 'Details needed' }}</p>
                <ul v-if="entry.externalRefs?.length" aria-label="Provider IDs">
                  <li v-for="ref in entry.externalRefs" :key="ref.provider + ':' + ref.externalId">
                    {{ ref.provider }} · {{ ref.externalId }}
                  </li>
                </ul>
                <p v-else>No provider IDs</p>
              </article>
            </div>
            <p v-if="conflict" role="alert">{{ conflict }}</p>
            <form v-else @submit.prevent="merge">
              <label class="confirm">
                <input v-model="confirmed" type="checkbox" required :disabled="busy">
                These are the same work, and the editions and progress numbering are compatible.
              </label>
              <button type="submit" :disabled="busy || !canMerge">Confirm merge into {{ target.title }}</button>
            </form>
          </template>
        </section>
      </template>
    </section>

    <h3>Entries needing details</h3>
    <p v-if="queueError" role="alert">{{ queueError }}</p>
    <p v-else-if="!rows.length && !loading">No saved works need review.</p>
    <ul v-if="rows.length">
      <li v-for="row in rows" :key="row.id">
        <button type="button" :disabled="busy" @click="open(row.id)">{{ row.title }}</button> {{ row.kind }}
      </li>
    </ul>
    <button v-if="next || queueError" type="button" :disabled="busy || loading" @click="load(next)">
      {{ queueError ? 'Retry queue' : 'More works' }}
    </button>
  </section>
</template>

<script setup>
import {onMounted,ref} from 'vue'
import {axiosAuth} from '../../axiosInterceptor'
import {isGame,pagePath,useWorkReview} from './useWorkReview'

const props = defineProps({reviewId:String})
const {rows,next,queueError,loading,work,lookupId,title,synopsis,targetId,target,confirmed,
  busy,error,message,stale,editable,canCompare,changed,canSave,conflict,canMerge,
  load,open,enrich,compare,merge} = useWorkReview()

const issues = ref([]), checked = ref(0), scanning = ref(false), cursor = ref(), scanError = ref('')
const route = '/api/admin/work-review/reading'
async function scanComics(after) {
  scanning.value = true
  scanError.value = ''
  if (!after) {
    issues.value = []
    checked.value = 0
    cursor.value = undefined
  }
  try {
    const {data} = await axiosAuth.get(route+'/coverage',{params:{after}})
    issues.value.push(...data.rows)
    checked.value += data.checked
    cursor.value = data.next
  } catch {
    scanError.value = 'Could not check saved comic pages. Try again.'
  } finally { scanning.value = false }
}
async function repair(row) {
  row.pending = true
  scanError.value = ''
  try {
    await axiosAuth.post(route+'/'+row.id+'/repair',{})
    row.queued = true
  } catch {
    scanError.value = 'Could not queue this title. Check the latest saved details.'
  } finally { row.pending = false }
}

onMounted(() => {
  if (props.reviewId) open(props.reviewId)
  load()
})
</script>

<style scoped>
.work-review, section, form, label, article { display: grid; gap: .75rem; min-width: 0; }
.work-review { padding-block: 1rem; overflow-wrap: anywhere; }
section, article { align-content: start; padding: 1rem; border: 1px solid var(--clr-border); border-radius: var(--radius); }
.lookup, .confirm { display: flex; align-items: end; gap: .75rem; flex-wrap: wrap; }
.confirm { align-items: baseline; flex-wrap: nowrap; }
.comparison { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 20rem), 1fr)); gap: 1rem; }
input:not([type="checkbox"]), textarea, button {
  border: 1px solid var(--clr-border); border-radius: var(--radius-xs); background: var(--clr-bg);
  color: inherit; font: inherit; padding: .55rem; min-width: 0; max-width: 100%;
}
button { justify-self: start; background: var(--clr-btn-bg); color: var(--clr-btn); cursor: pointer; }
button:disabled { cursor: default; opacity: .5; }
li { margin-block: .35rem; }
a { color: var(--clr-primary-400); }
</style>
