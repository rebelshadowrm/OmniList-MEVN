<template>
  <section id="list-transfer" class="list-transfer">
    <SettingsLibraryBackup />
    <h2>Import and export lists</h2>
    <p>Bring a list into OmniList, or download your list for backup. Imported status, progress, and ratings appear on your shared list; notes, personal tags, and versions stay private.</p>
    <div class="transfer-actions">
      <button :disabled="busy" @click="download('json')">Export JSON</button>
      <button :disabled="busy" @click="download('csv')">Export CSV</button>
      <a class="transfer-download" href="/api/companion/v1/export">Export private companion data</a>
      <button :disabled="busy" @click="download('csv', true)">Download CSV template</button>
    </div>
    <p>For manually maintained game or AVN lists, use the CSV template. An F95 thread ID can create a game link; VNDB games must already be imported into the catalog. Books use Open Library work IDs, and films/TV use TMDB IDs.</p>
    <LocalGenImport />
    <form class="transfer-form" @submit.prevent="upload">
      <label>File format<select v-model="format" :disabled="busy" @change="resetPreview">
        <option value="omnilist-json">OmniList JSON</option><option value="omnilist-csv">OmniList CSV</option>
        <option value="mal-xml">MyAnimeList / compatible XML</option><option value="anilist-json">AniList list JSON</option>
      </select></label>
      <template v-if="format === 'anilist-json'">
        <label>Exported score format<select v-model="scoreFormat" required :disabled="busy" @change="resetPreview">
          <option value="">Choose the scale in your file</option><option value="POINT_100">0–100</option><option value="POINT_10">0–10</option>
          <option value="POINT_10_DECIMAL">0–10 with decimals</option><option value="POINT_5">0–5 stars</option><option value="POINT_3">0–3 faces</option>
        </select></label>
        <label>List type (if omitted in file)<select v-model="mediaType" :disabled="busy" @change="resetPreview"><option>ANIME</option><option>MANGA</option></select></label>
      </template>
      <label>List file<input type="file" accept=".json,.csv,.xml,.gz" :disabled="busy" required @change="chooseFile"></label>
      <p>Up to 1,000 entries and 5 MB per upload. XML gzip files are supported; extract ZIP files before uploading. AniList JSON must contain a MediaListCollection with media IDs and titles; exporter formats vary.</p>
      <button :disabled="busy || !file">Preview import</button>
    </form>
    <p v-if="busy" role="status">{{ activity }}</p>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="message" role="status">{{ message }}</p>
    <template v-if="preview && !result">
      <h3>Review your import</h3>
      <p>{{ counts.ready || 0 }} new, {{ counts.existing || 0 }} existing, {{ (counts.unmatched || 0) + (counts.invalid || 0) }} needing attention, {{ counts.duplicate || 0 }} duplicates.</p>
      <p v-if="preview.warning">{{ preview.warning }}</p>
      <button v-if="hasMal" :disabled="busy" @click="resolve">Match up to 50 MAL IDs</button>
      <label>Existing entries<select v-model="mode" :disabled="busy"><option value="skip">Keep existing entries</option><option value="update">Update selected existing entries with uploaded fields</option></select></label>
      <div class="transfer-actions"><button :disabled="busy" @click="selectEligible">Select eligible entries</button><button :disabled="busy" @click="selected = []">Clear selection</button></div>
      <div class="transfer-table">
        <table>
          <thead><tr><th>Select</th><th>Row / title</th><th>Type</th><th>Imported state</th><th>Match</th></tr></thead>
          <tbody><tr v-for="row in pageRows" :key="row.row">
            <td><input v-model="selected" type="checkbox" :value="row.row" :disabled="busy || !eligible(row)" :aria-label="`Import row ${row.row}`"></td>
            <td>{{ row.row }}. {{ row.entry?.title || row.title || 'Invalid entry' }}</td><td>{{ row.entry?.mediaType }}</td>
            <td v-if="row.entry">{{ row.entry.status || 'planning' }} · {{ row.entry.progress ?? 0 }} {{ row.entry.progressUnit }} · {{ row.entry.rating ?? 0 }}/10</td><td v-else>—</td>
            <td><p>{{ row.state }}<template v-if="row.entry"> · {{ row.entry.source }} {{ row.entry.externalId }}</template></p><p>{{ row.error || row.issue || row.notice }}</p>
              <form v-if="row.state === 'unmatched'" @submit.prevent="map(row)"><label>Matching {{ row.entry.mediaType === 'GAME' ? 'OmniList game' : row.entry.mediaType === 'BOOK' ? 'Open Library work' : ['MOVIE', 'TV'].includes(row.entry.mediaType) ? 'TMDB' : 'AniList' }} ID<input v-model="matches[row.row]" required maxlength="500" :disabled="busy"></label><button :disabled="busy">Use this ID</button></form>
            </td>
          </tr></tbody>
        </table>
      </div>
      <div class="transfer-actions"><button :disabled="busy || page === 1" @click="page--">Previous</button><span>Page {{ page }} of {{ pages }}</span><button :disabled="busy || page >= pages" @click="page++">Next</button></div>
      <p>{{ selected.length }} selected. Nothing is saved until you apply the import. Existing entries are never deleted.</p>
      <button :disabled="busy || !selected.length" @click="apply">Apply {{ selected.length }} selected entries</button>
    </template>
    <template v-if="result">
      <h3>Import results</h3><p>{{ result.added }} added, {{ result.updated }} updated, {{ result.skipped }} skipped, {{ result.failed }} failed.</p>
      <ul v-if="result.failed"><li v-for="row in result.rows.filter(r => r.state === 'failed')" :key="row.row">Row {{ row.row }}: {{ row.message }}</li></ul>
      <p v-if="result.failed">Successful entries were saved. Upload again to retry failed entries; keep existing entries to avoid changing successful imports.</p>
    </template>
  </section>
</template>
<script>
import Transfer, {readListFile} from '../../services/ListTransferService'
import LocalGenImport from './LocalGenImport.vue'
import SettingsLibraryBackup from './SettingsLibraryBackup.vue'
export default {
  components: {LocalGenImport,SettingsLibraryBackup},
  data: () => ({format: 'omnilist-json', scoreFormat: '', mediaType: 'ANIME', file: null, preview: null, result: null, selected: [], matches: {}, mode: 'skip', page: 1, busy: false, activity: '', error: '', message: ''}),
  computed: {
    counts() { return (this.preview?.rows ?? []).reduce((counts, row) => ({...counts, [row.state]: (counts[row.state] ?? 0) + 1}), {}) },
    hasMal() { return this.preview?.rows.some(r => r.state === 'unmatched' && r.entry?.source === 'MAL' && !r.malAttempted) },
    pages() { return Math.max(1, Math.ceil((this.preview?.rows.length ?? 0) / 25)) },
    pageRows() { return this.preview?.rows.slice((this.page - 1) * 25, this.page * 25) ?? [] },
  },
  methods: {
    resetPreview() { this.preview = null; this.result = null; this.selected = []; this.error = ''; this.message = ''; this.page = 1 },
    chooseFile(event) { this.file = event.target.files[0] ?? null; this.resetPreview() },
    eligible(row) { return row.state === 'ready' || (row.state === 'unmatched' && row.canSavePlaceholder) ||
      (row.state === 'existing' && this.mode === 'update') },
    selectEligible() { this.selected = this.preview.rows.filter(this.eligible).map(r => r.row) },
    async action(activity, operation) {
      this.busy = true; this.activity = activity; this.error = ''; this.message = ''
      try { await operation() } catch (error) {
        let data = error.response?.data
        if (data instanceof Blob) { try { data = JSON.parse(await data.text()) } catch { data = null } }
        this.error = data?.message ?? error.message ?? 'List transfer failed.'
      } finally { this.busy = false }
    },
    upload() { return this.action('Reading and checking your file…', async () => { this.resetPreview(); this.preview = await Transfer.preview(await readListFile(this.file), this.format, {scoreFormat: this.scoreFormat, mediaType: this.mediaType}); this.selectEligible() }) },
    resolve() { return this.action('Matching MAL IDs on AniList…', async () => { this.preview = await Transfer.resolve(this.preview.id); this.selectEligible(); this.message = 'Matching finished. Review unresolved entries before applying.' }) },
    map(row) { return this.action('Checking the supplied ID…', async () => { this.preview = await Transfer.map(this.preview.id, row.row, this.matches[row.row]); this.selectEligible() }) },
    apply() { return this.action('Saving selected entries…', async () => { this.result = await Transfer.apply(this.preview.id, this.selected, this.mode) }) },
    download(format, template = false) { return this.action('Preparing your download…', () => Transfer.download(format, template)) },
  },
  watch: {mode() { if (this.preview) this.selectEligible() }},
}
</script>
<style scoped>
.list-transfer { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1rem; grid-column: 1 / -1; }
.list-transfer :deep(:is(select, input, button)) { min-width: 0; max-width: 100%; box-sizing: border-box; }
.list-transfer :deep(button) { height: auto; white-space: normal; overflow-wrap: anywhere; }
h2 { font-size: var(--txt-med); color: var(--clr-primary-200); }
.transfer-actions { display: flex; flex-wrap: wrap; align-items: center; gap: .75rem; }
.transfer-form, label, td form { display: grid; grid-template-columns: minmax(0, 1fr); gap: .5rem; }
.transfer-form { max-width: 40rem; gap: 1rem; }
button, input, select, .transfer-download { padding: .5rem; border: 1px solid var(--clr-border); border-radius: var(--radius-sm); }
button, .transfer-download { background: var(--clr-btn-bg); color: var(--clr-btn); cursor: pointer; }
input, select { background: var(--clr-bg); color: var(--clr-text); }
button:disabled { cursor: default; opacity: .5; }
.transfer-table { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; }
th, td { padding: .75rem; text-align: left; border-bottom: 1px solid var(--clr-border); vertical-align: top; }
td p { overflow-wrap: anywhere; }
</style>
