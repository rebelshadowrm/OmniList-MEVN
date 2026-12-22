<template>
  <main v-if="owner" :key="owner" class="discovery">
    <h1>Discovery &amp; local library</h1>
    <div class="controls">
      <RouterLink to="/discovery/games">My private games</RouterLink>
      <RouterLink to="/discovery/reading">My reading places</RouterLink>
    </div>
    <p>Import Browser game discoveries, saved F95 records, or local-game exports. Review exact source IDs and any title suggestions before saving.</p>
    <p role="status" aria-live="polite">{{ message }}</p>
    <fieldset :disabled="busy">
      <legend>Preview an import</legend>
      <label>Saved JSON file <input type="file" accept=".json,application/json" @change="readFile" /></label>
      <label>Or paste JSON <textarea v-model="content" rows="5" placeholder='[{"title":"Example","url":"https://f95zone.to/threads/example.123/"}]' /></label>
      <button @click="previewImport">Preview import</button>
      <p>Preview saves a draft. Apply records the discoveries as seen. Review, follow, and library actions are separate.</p>
      <label>Resume import ID <input v-model="resumeId" /></label><button @click="resumeImport">Load saved preview</button>
    </fieldset>
    <section v-if="preview" aria-label="Import preview">
      <h2>Import preview</h2>
      <p>Import ID: {{ preview.id }}</p>
      <p>{{ preview.counts.records }} records · {{ preview.counts.unique }} identities · {{ preview.counts.duplicateRows }} duplicate rows · {{ preview.counts.existing }} existing observations · {{ preview.counts.invalid }} invalid · {{ preview.counts.unresolved }} unresolved installations</p>
      <button :disabled="busy || preview.counts.invalid === preview.counts.records" @click="applyImport">Apply valid observations / resume</button>
      <p>{{ preview.applied.length }} rows saved. Invalid records are retained in this preview for correction.</p>
      <div class="table-scroll"><table><thead><tr><th>Row</th><th>Title / identity</th><th>Result</th></tr></thead>
        <tbody><tr v-for="row in preview.rows" :key="row.index"><td>{{ (row.recordIndex ?? row.index) + 1 }}</td><td>{{ row.title }}<p>{{ sourceLabel(row) }}</p>
          <p v-if="row.origin === 'browser' && row.evidence.record.aliases.length">{{ row.evidence.record.aliases.join(' · ') }}</p></td>
          <td>{{ previewResult(row) }}<p v-if="row.candidates?.length">{{ row.candidates.length }} title suggestions require review</p>
          <p v-if="row.proposedScore != null">Tier {{ row.evidence.record.personalTier }} → {{ row.proposedScore }}/100 (preview only)</p></td></tr></tbody></table></div>
    </section>
    <section aria-label="Saved observations">
      <h2>Saved observations ({{ records.length }})</h2>
      <div class="controls">
        <label>Game inbox
          <select v-model="gameView"><option v-for="[value,name] in gameViews" :key="value" :value="value">{{ name }}</option></select>
        </label>
        <label>Grade
          <select v-model="grade"><option value="">Any grade</option><option v-for="value in ['S','A','B','C','D']" :key="value">{{ value }}</option></select>
        </label>
        <label>Search title, source ID or path <input v-model="search" /></label>
        <label v-for="field in filterFields" :key="field.key">{{ field.label }}
          <select v-model="filters[field.key]"><option value="">All</option><option v-for="value in field.options" :key="value" :value="value">{{ label(value) }}</option></select>
        </label>
        <label>Sort <select v-model="sort"><option value="priority">Existing numeric score</option><option value="updates">Highest-rated updates first</option><option value="title">Title</option></select></label>
        <button :disabled="busy" @click="reload">Reload saved results</button>
      </div>
      <p>{{ filtered.length }} shown</p>
      <article v-for="record in filtered" :key="record._id">
        <h3>{{ record.title }}</h3>
        <p v-if="nextGameAction(record)">{{ nextGameAction(record) }}</p>
        <p v-if="record.provider">{{ record.provider }} {{ record.providerId }} · {{ record.entityId ? 'Matched' : 'Private observation' }}</p>
        <p>{{ label(record.review) }} · {{ label(followState(record)) }} · {{ label(record.state) }} · {{ label(record.decision) }}</p>
        <p>Ownership {{ label(record.ownership) }} · Installation {{ label(record.installation) }} · Recorded installed version {{ record.installedVersion ?? 'unknown' }} · Saved game version {{ record.savedVersion ?? 'unknown' }}</p>
        <p>Personal status {{ label(record.personalStatus) }} · Publisher status {{ label(record.publisherStatus) }}</p>
        <p>Last played {{ record.lastPlayedAt ? new Date(record.lastPlayedAt).toLocaleString() : 'unknown' }} · Played version {{ record.lastPlayedVersion ?? 'unknown' }} · Grade {{ personalGrade(record) || '—' }}</p>
        <p>Library rating {{ record.library?.rating > 0 ? record.library.rating + '/10' : 'unrated' }} · Original score {{ record.personal?.score ?? 'unknown' }} · Tier {{ record.personal?.personalTier ?? 'unknown' }}</p>
        <p v-if="record.path">{{ record.path }} · Latest local observation {{ record.observedVersion ?? 'unknown' }} · Original status {{ record.personal?.status ?? 'unknown' }}</p>
        <p v-if="record.personal?.notes">{{ record.personal.notes }}</p>
        <p v-if="!record.sources.length">Latest known release unknown</p>
        <div v-for="source in record.sources" :key="source.id">
          <a v-if="source.url" :href="source.url" target="_blank" rel="noopener noreferrer">{{ source.source }} {{ source.externalId }}</a>
          <span v-else>{{ source.source }} {{ source.externalId }}</span>
          <p>Latest known release {{ source.currentVersion ?? 'unknown' }} · {{ label(source.freshness) }} · {{ source.freshness === 'fresh' ? label(source.versionState) : 'Check before comparing' }} · Publisher {{ label(source.publisherStatus) }}</p>
          <p>Last checked {{ source.lastChecked || 'never' }} · Last success {{ source.lastSuccess || 'never' }}<span v-if="source.error"> · {{ source.error.code }}</span></p>
        </div>
        <div class="controls">
          <button :disabled="busy" @click="update(record, {action: 'review', reviewed: record.review !== 'reviewed'})">{{ record.review === 'reviewed' ? 'Mark as seen' : 'Mark reviewed' }}</button>
          <button :disabled="busy || !record.entityId" @click="setFollow(record)">{{ record.followed ? 'Unfollow title' : 'Follow title' }}</button>
          <label>Ownership <select :value="record.ownership" :disabled="busy" @change="setValue(record, 'ownership', $event)"><option v-for="value in ownership" :key="value" :value="value">{{ label(value) }}</option></select></label>
          <label>Installation <select :value="record.installation" :disabled="busy" @change="setValue(record, 'installation', $event)"><option v-for="value in installations" :key="value" :value="value">{{ label(value) }}</option></select></label>
        </div>
        <div class="controls">
          <label>Observation state <select :value="record.state" :disabled="busy" @change="changeState(record, $event)"><option v-for="value in states" :key="value" :value="value" :disabled="value === 'installed' && !record.path">{{ label(value) }}</option></select></label>
          <label>{{ record.provider === 'ITCHIO' ? 'itch.io project ID (creator/project)' : record.origin === 'browser' ? 'F95 thread ID' : 'F95 thread URL or ID' }} <input v-model="matches[record._id]" /></label>
          <button :disabled="busy || !matches[record._id]" @click="saveMatch(record)">{{ record.entityId ? 'Replace match manually' : 'Save manual match' }}</button>
          <button :disabled="busy || !record.entityId" @click="addLibrary(record)">Add to library (preserve existing)</button>
          <button :disabled="busy || !record.entityId" @click="checkUpdates(record)">Check updates</button>
          <router-link v-if="record.threadId && record.kind === 'discovered'" :to="'/discovery/games/' + record.threadId">Private game page</router-link>
          <router-link v-if="record.entityId" :to="`/games/${record.entityId}`">Open game / edit personal fields</router-link>
        </div>
        <p v-if="record.rejectedEntities.length">{{ record.rejectedEntities.length }} rejected candidates retained</p>
        <ul v-if="record.candidates.length"><li v-for="candidate in record.candidates" :key="candidate.threadId">
          {{ candidate.title }} · F95 {{ candidate.threadId }} · {{ candidate.reason }}
          <button :disabled="busy" @click="accept(record, candidate)">Confirm match</button>
          <button :disabled="busy || !candidate.entityId" @click="reject(record, candidate)">Reject candidate</button>
        </li></ul>
        <details><summary>Provenance ({{ record.provenance.length }} saved records)</summary>
          <div v-for="p in record.provenance" :key="p.digest"><p>{{ p.importedFrom }} · exported {{ p.generatedAt || 'unknown' }} · imported {{ p.importedAt || 'unknown' }}</p><pre>{{ JSON.stringify(p.record, null, 2) }}</pre></div>
        </details>
      </article>
    </section>
  </main>
  <p v-else role="status">Sign in to see your private game inbox.</p>
</template>
<script>
import useUser from '../composables/user'
import discoveryFor from '../services/DiscoveryService'
import {gameViews, inGameView, personalGrade, nextGameAction} from '../utils/pilotFilters'

const states = ['discovered', 'watchlist', 'installed', 'ignored']
const ownership = ['unknown', 'owned', 'not_owned']
const installations = ['unknown', 'installed', 'not_installed']
const versions = ['newer', 'review', 'same', 'older', 'unknown']
const labels = {
  source: 'Exact source', not_followed: 'Not followed', not_owned: 'Not owned', not_installed: 'Not installed',
  newer: 'Newer release', older: 'Older release', same: 'Same version', review: 'Version needs review',
}

const emptyInbox = () => ({
  content:'', resumeId:'', preview:null, records:[], matches:{}, search:'', filters:{}, sort:'updates',
  busy:false, message:'', gameView:'all', grade:'',
})
export default {
  setup() { const {initializeUser} = useUser(); return {initializeUser} },
  data: () => ({...emptyInbox(),states,ownership,installations,gameViews,session:null}),
  computed: {
    owner() { return useUser().getUser().value.user?._id },
    filterFields() {
      return [
        {key: 'state', label: 'Observation state', options: states},
        {key: 'decision', label: 'Match', options: ['unresolved', 'source', 'manual', 'rejected']},
        {key: 'review', label: 'Review', options: ['seen', 'reviewed']},
        {key: 'follow', label: 'Follow', options: ['followed', 'not_followed']},
        {key: 'ownership', label: 'Ownership', options: ownership},
        {key: 'installation', label: 'Installation', options: installations},
        {key: 'release', label: 'Release comparison', options: versions},
        {key: 'personalStatus', label: 'Personal status', options: [...new Set(['unknown', ...this.records.map(r => r.personalStatus ?? 'unknown')])]},
        {key: 'publisherStatus', label: 'Publisher status', options: [...new Set(['unknown', ...this.records.map(r => r.publisherStatus)])]},
      ]
    },
    filtered() {
      const query = this.search.trim().toLowerCase()
      return this.records.filter(record => {
        if (!inGameView(record,this.gameView) || (this.grade && personalGrade(record) !== this.grade)) return false
        const aliases = Array.isArray(record.personal?.aliases) ? record.personal.aliases : []
        const key = [record.title, record.path, record.provider, record.providerId, ...aliases].join(' ').toLowerCase()
        return key.includes(query) && Object.entries(this.filters).every(([field, value]) => {
          if (!value) return true
          if (field === 'follow') return this.followState(record) === value
          if (field === 'release') return this.releaseState(record) === value
          return (record[field] ?? 'unknown') === value
        })
      }).sort((a, b) => {
        if (this.sort === 'updates') {
          const difference = Number(this.releaseState(b) === 'newer') - Number(this.releaseState(a) === 'newer')
          if (difference) return difference
        }
        if (this.sort !== 'title') {
          const difference = (b.numericPriority ?? -1) - (a.numericPriority ?? -1)
          if (difference) return difference
        }
        return a.title.localeCompare(b.title)
      })
    },
  },
  watch: {
    owner() { this.openInbox() },
  },
  async mounted() {
    await this.initializeUser()
    if (this.owner && !this.session) this.openInbox()
  },
  beforeUnmount() { this.session?.abort() },
  methods: {
    personalGrade, nextGameAction,
    openInbox() {
      this.session?.abort()
      Object.assign(this,emptyInbox())
      this.session = this.owner ? new AbortController() : null
      if (this.session) this.reload()
    },
    async action(run) {
      if (!this.owner || !this.session || this.busy) return
      const {signal} = this.session
      this.busy = true
      this.message = ''
      try {
        const changes = await run(discoveryFor(this.owner,signal))
        if (!signal.aborted) Object.assign(this,changes)
      } catch (error) {
        if (!signal.aborted) this.message = error.response?.data?.message || error.message
      } finally {
        if (!signal.aborted) this.busy = false
      }
    },
    reload() { return this.action(async api => ({records:await api.list()})) },
    readFile(event) {
      const file = event.target.files?.[0]
      if (!file) return
      if (file.size > 14000000) { this.message = 'Maximum file size is 14 MB'; return }
      return this.action(async () => ({content:await file.text(),preview:null}))
    },
    previewImport() {
      this.preview = null
      return this.action(async api => {
        const preview = await api.preview(this.content)
        return {preview,resumeId:preview.id}
      })
    },
    resumeImport() { return this.action(async api => ({preview:await api.resume(this.resumeId)})) },
    applyImport() {
      return this.action(async api => ({
        preview:await api.apply(this.preview.id),records:await api.list(),message:'Observations saved.',
      }))
    },
    refreshAfter(change,message='') {
      return this.action(async api => {
        const result = await change(api)
        return {records:await api.list(),message:message || result?.message || ''}
      })
    },
    update(record, patch) { return this.refreshAfter(api=>api.reconcile(record,patch),'Reconciliation saved') },
    saveMatch(record) {
      const value = this.matches[record._id]
      const selector = record.provider === 'ITCHIO' ? {provider: 'ITCHIO', providerId: value} : {threadId: value}
      return this.update(record, {action: 'match', ...selector})
    },
    accept(record, candidate) { return this.update(record, {action: 'match', entityId: candidate.entityId, threadId: candidate.threadId}) },
    reject(record, candidate) { return this.update(record, {action: 'reject', entityId: candidate.entityId}) },
    changeState(record, event) { return this.update(record, {action: 'state', state: event.target.value}) },
    setValue(record, field, event) { return this.update(record, {action: field, value: event.target.value}) },
    setFollow(record) { return this.refreshAfter(api=>api.follow(record._id,!record.followed)) },
    addLibrary(record) { return this.refreshAfter(api=>api.library(record._id)) },
    checkUpdates(record) { return this.refreshAfter(api=>api.check(record._id)) },
    label(value) {
      const normalized = String(value ?? 'unknown')
      return labels[normalized] ?? (normalized.charAt(0).toUpperCase() + normalized.slice(1).replaceAll('_', ' '))
    },
    followState(record) { return record.followed ? 'followed' : 'not_followed' },
    releaseState(record) { return versions.find(version => record.sources.some(source => source.freshness === 'fresh' && source.versionState === version)) ?? 'unknown' },
    sourceLabel(row) { return row.origin === 'browser' ? row.identity.source + ' ' + row.identity.externalId : row.identity?.url ?? row.path },
    previewResult(row) {
      if (row.error) return row.error
      if (row.duplicate) return 'Duplicate source ID. Evidence will be retained.'
      if (row.existing) return 'Existing observation. Review and personal fields will be preserved.'
      if (row.exactEntityId) return 'Exact source ID matched the existing catalog.'
      if (row.identity) return 'Explicit source ID. Apply will create its catalog entry.'
      return 'Unresolved local installation'
    },
  },
}
</script>
<style scoped>
.discovery { display: grid; gap: 1.5rem; padding: 1.5rem; color: var(--clr-text); }
fieldset, article { border: 1px solid var(--clr-border); border-radius: var(--radius-sm); padding: 1rem; display: grid; gap: .75rem; }
article { margin-block: 1rem; background: var(--clr-secondary-800-3); }
label { display: grid; gap: .35rem; }
input, textarea, select { color: var(--clr-text); background: var(--clr-bg); border: 1px solid var(--clr-border); padding: .5rem; }
button { color: var(--clr-btn); background: var(--clr-btn-bg); padding: .5rem .75rem; border-radius: var(--radius-sm); cursor: pointer; }
button:disabled { opacity: .5; cursor: default; }
.controls { display: flex; flex-wrap: wrap; gap: .75rem; align-items: end; }
.discovery :is(fieldset,section,article,div,label,input,select,textarea,button) { min-width: 0; box-sizing: border-box; max-width: 100%; }
.discovery :is(h3,button,a) { height: auto; overflow-wrap: anywhere; white-space: normal; }
.table-scroll { max-height: 24rem; overflow: auto; }
table { width: 100%; border-collapse: collapse; }
td, th { padding: .75rem; border-bottom: 1px solid var(--clr-border); text-align: left; vertical-align: top; }
p, pre { overflow-wrap: anywhere; }
pre { white-space: pre-wrap; max-height: 24rem; overflow: auto; }
</style>
