<template>
  <main class="discovery">
    <h1>Discovery &amp; local library</h1>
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
        <p>{{ label(record.review) }} · {{ label(followState(record)) }} · {{ label(record.state) }} · {{ label(record.decision) }}</p>
        <p>Ownership {{ label(record.ownership) }} · Installation {{ label(record.installation) }} · Recorded installed version {{ record.installedVersion ?? 'unknown' }} · Saved game version {{ record.savedVersion ?? 'unknown' }}</p>
        <p>Personal status {{ label(record.personalStatus) }} · Publisher status {{ label(record.publisherStatus) }}</p>
        <p>Library rating {{ record.library?.rating > 0 ? record.library.rating + '/10' : 'unrated' }} · Original score {{ record.personal?.score ?? 'unknown' }} · Tier {{ record.personal?.personalTier ?? 'unknown' }}</p>
        <p v-if="record.path">{{ record.path }} · Latest local observation {{ record.observedVersion ?? 'unknown' }} · Original status {{ record.personal?.status ?? 'unknown' }}</p>
        <p v-if="record.personal?.notes">{{ record.personal.notes }}</p>
        <p v-if="!record.sources.length">Latest known release unknown</p>
        <div v-for="source in record.sources" :key="source.id">
          <a v-if="source.url" :href="source.url" target="_blank" rel="noopener noreferrer">{{ source.source }} {{ source.externalId }}</a>
          <span v-else>{{ source.source }} {{ source.externalId }}</span>
          <p>Latest known release {{ source.currentVersion ?? 'unknown' }} · {{ label(source.versionState) }} · Publisher {{ label(source.publisherStatus) }}</p>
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
</template>
<script>
import useUser from '../composables/user'
import Discovery from '../services/DiscoveryService'

const states = ['discovered', 'watchlist', 'installed', 'ignored']
const ownership = ['unknown', 'owned', 'not_owned']
const installations = ['unknown', 'installed', 'not_installed']
const versions = ['newer', 'review', 'same', 'older', 'unknown']
const labels = {
  source: 'Exact source', not_followed: 'Not followed', not_owned: 'Not owned', not_installed: 'Not installed',
  newer: 'Newer release', older: 'Older release', same: 'Same version', review: 'Version needs review',
}

export default {
  setup() { const {initializeUser} = useUser(); return {initializeUser} },
  data: () => ({
    content: '', resumeId: '', preview: null, records: [], matches: {}, search: '', filters: {}, sort: 'updates',
    busy: true, message: '', states, ownership, installations,
  }),
  computed: {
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
  async mounted() {
    await this.initializeUser()
    await this.reload()
  },
  methods: {
    async action(fn) { this.busy = true; this.message = ''; try { await fn() } catch (e) { this.message = e.response?.data?.message || e.message } finally { this.busy = false } },
    reload() { return this.action(async () => { this.records = await Discovery.list() }) },
    async readFile(event) { const file = event.target.files?.[0]; if (!file) return; if (file.size > 14000000) { this.message = 'Maximum file size is 14 MB'; return } this.content = await file.text() },
    previewImport() { return this.action(async () => { this.preview = null; this.preview = await Discovery.preview(this.content); this.resumeId = this.preview.id }) },
    resumeImport() { return this.action(async () => { this.preview = await Discovery.resume(this.resumeId) }) },
    applyImport() { return this.action(async () => { this.preview = await Discovery.apply(this.preview.id); this.records = await Discovery.list(); this.message = 'Observations saved.' }) },
    update(record, patch) { return this.action(async () => { await Discovery.reconcile(record, patch); this.records = await Discovery.list(); this.message = 'Reconciliation saved' }) },
    saveMatch(record) {
      const value = this.matches[record._id]
      const selector = record.provider === 'ITCHIO' ? {provider: 'ITCHIO', providerId: value} : {threadId: value}
      return this.update(record, {action: 'match', ...selector})
    },
    accept(record, candidate) { return this.update(record, {action: 'match', entityId: candidate.entityId, threadId: candidate.threadId}) },
    reject(record, candidate) { return this.update(record, {action: 'reject', entityId: candidate.entityId}) },
    changeState(record, event) { return this.update(record, {action: 'state', state: event.target.value}) },
    setValue(record, field, event) { return this.update(record, {action: field, value: event.target.value}) },
    setFollow(record) { return this.action(async () => { await Discovery.follow(record._id, !record.followed); this.records = await Discovery.list() }) },
    addLibrary(record) { return this.action(async () => { this.message = (await Discovery.library(record._id)).message; this.records = await Discovery.list() }) },
    checkUpdates(record) { return this.action(async () => { this.message = (await Discovery.check(record._id)).message; this.records = await Discovery.list() }) },
    label(value) {
      const normalized = String(value ?? 'unknown')
      return labels[normalized] ?? (normalized.charAt(0).toUpperCase() + normalized.slice(1).replaceAll('_', ' '))
    },
    followState(record) { return record.followed ? 'followed' : 'not_followed' },
    releaseState(record) { return versions.find(version => record.sources.some(source => source.versionState === version)) ?? 'unknown' },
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
.table-scroll { max-height: 24rem; overflow: auto; }
table { width: 100%; border-collapse: collapse; }
td, th { padding: .75rem; border-bottom: 1px solid var(--clr-border); text-align: left; vertical-align: top; }
p, pre { overflow-wrap: anywhere; }
pre { white-space: pre-wrap; max-height: 24rem; overflow: auto; }
</style>
