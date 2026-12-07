<template>
  <div class="game-page">
    <header class="game-heading">
      <div><h1>{{ classification === 'AVN' ? 'Adult visual novels' : classification === 'VN' ? 'Visual novels' : 'Games' }}</h1>
        <p>One library entry, with sources from VNDB, F95, Steam, and itch.io.</p></div>
      <nav aria-label="Game catalogs"><router-link to="/games">All games</router-link><router-link to="/vn">Visual novels</router-link><router-link to="/avn">AVNs</router-link></nav>
    </header>
    <p v-if="error" role="alert">{{ error }}</p>
    <form class="game-toolbar" @submit.prevent="searchCatalog(1)">
      <label>Search saved games<input v-model="query" maxlength="200" type="search" placeholder="Game title"></label>
      <label class="game-check"><input v-model="includeAdult" type="checkbox" @change="searchCatalog(1)"> Include adult and unclassified games</label>
      <button :disabled="busy">Search</button>
    </form>
    <p v-if="loading" role="status">Loading games…</p>
    <div class="game-grid">
      <article v-for="game in results" :key="game.id" class="game-panel">
        <router-link :to="`/games/${game.id}`"><h2>{{ game.title.userPreferred }}</h2></router-link>
        <p>{{ game.classifications.join(' · ') || 'Unclassified' }}</p>
        <p>{{ game.sources.map(source => source.source).join(' · ') }}</p>
      </article>
    </div>
    <p v-if="!loading && !results.length">No saved games match. Search VNDB or import a thread below. Adult and unclassified games are hidden unless included above.</p>
    <div class="game-toolbar"><button :disabled="page <= 1 || loading" @click="searchCatalog(page - 1)">Previous</button><span>Page {{ page }}</span><button :disabled="!more || loading" @click="searchCatalog(page + 1)">Next</button></div>
    <section class="game-panel">
      <h2>Find a visual novel on VNDB</h2>
      <p>External results are text-only and may include adult titles. Import a result to create its OmniList page.</p>
      <form class="game-toolbar" @submit.prevent="discover(1)"><label>VNDB title<input v-model="discoveryQuery" required maxlength="200" type="search"></label><button :disabled="busy">Search VNDB</button></form>
      <p v-if="discoverySearched && !candidates.length && !busy">No VNDB matches.</p>
      <ul class="game-candidates"><li v-for="candidate in candidates" :key="candidate.externalId"><div><strong>{{ candidate.metadata.title }}</strong><p>{{ candidate.metadata.developer }} · <a :href="candidate.url" target="_blank" rel="noopener noreferrer">{{ candidate.externalId }}</a></p></div><button v-if="loggedIn" :disabled="busy" @click="importGame('VNDB', candidate.externalId)">Import</button></li></ul>
      <div v-if="discoverySearched" class="game-toolbar"><button :disabled="discoveryPage <= 1 || busy" @click="discover(discoveryPage - 1)">Previous results</button><span>Page {{ discoveryPage }}</span><button :disabled="!discoveryMore || busy" @click="discover(discoveryPage + 1)">More results</button></div>
    </section>
    <section class="game-panel">
      <h2>Import by source</h2><p>Use a VNDB ID or F95 thread URL/ID. Steam and itch.io links can be attached on the game's page.</p>
      <form v-if="loggedIn" class="game-toolbar" @submit.prevent="importGame(importSource, importId)"><label>Source<select v-model="importSource"><option>VNDB</option><option>F95</option></select></label><label>ID or URL<input v-model="importId" required maxlength="500" placeholder="v12345 or https://f95zone.to/threads/294820/"></label><button :disabled="busy">Import game</button></form>
      <p v-else><router-link to="/login">Log in</router-link> to import games and keep your library.</p>
    </section>
    <section v-if="isAdmin" class="game-panel">
      <h2>Create an OmniList catalog entry</h2>
      <p>Create a shared entry for an unlisted title. You can attach provider IDs later.</p>
      <form class="game-toolbar" @submit.prevent="createGame">
        <label>Title<input v-model.trim="entryTitle" required maxlength="200"></label>
        <label>Developer (optional)<input v-model.trim="entryDeveloper" maxlength="160"></label>
        <button :disabled="busy">Create catalog entry</button>
      </form>
    </section>
  </div>
</template>

<script>
import useUser from '../composables/user'
import GameService, {errorMessage} from '../services/GameService'
export default {
  props: {classification: {type: String, default: ''}},
  setup() { const {getIsLoggedIn, getUser} = useUser(); return {loggedIn: getIsLoggedIn(), session: getUser()} },
  data: () => ({query: '', includeAdult: false, results: [], page: 1, more: false, loading: false, busy: false, error: '', discoveryQuery: '', candidates: [], discoveryPage: 1, discoveryMore: false, discoverySearched: false, importSource: 'VNDB', importId: '', searchRun: 0, entryTitle: '', entryDeveloper: '', pendingEntry: null}),
  computed: {isAdmin() { return this.loggedIn && this.session?.user?.role === 'ADMIN' }},
  mounted() { this.includeAdult = localStorage.getItem('omni-games-include-adult') === 'true'; this.searchCatalog(1) },
  watch: {classification() { this.searchCatalog(1) }},
  methods: {
    async searchCatalog(page) {
      const run = ++this.searchRun
      this.loading = true; this.error = ''
      localStorage.setItem('omni-games-include-adult', String(this.includeAdult))
      try {
        const data = await GameService.search({search: this.query, page, classification: this.classification || undefined, includeAdult: this.includeAdult})
        if (run !== this.searchRun) return
        this.results = data.results; this.more = data.more; this.page = page
      } catch (error) { if (run === this.searchRun) this.error = errorMessage(error) }
      finally { if (run === this.searchRun) this.loading = false }
    },
    async discover(page) {
      this.busy = true; this.error = ''; this.discoverySearched = true
      try { const data = await GameService.discover(this.discoveryQuery, page); this.candidates = data.results; this.discoveryMore = data.more; this.discoveryPage = page }
      catch (error) { this.error = errorMessage(error) }
      finally { this.busy = false }
    },
    async importGame(source, id, title) {
      this.busy = true; this.error = ''
      try { const game = await GameService.import(source, id, title); await this.$router.push(`/games/${game.id}`) }
      catch (error) { this.error = errorMessage(error) }
      finally { this.busy = false }
    },
    async createGame() {
      if (this.busy) return
      const media = {kind: this.classification || 'GAME', title: this.entryTitle, shared: true,
        ...(this.entryDeveloper && {developer: this.entryDeveloper})}
      const payload = JSON.stringify(media)
      if (this.pendingEntry?.payload !== payload) this.pendingEntry = {payload, key: crypto.randomUUID()}
      this.busy = true; this.error = ''
      try {
        const game = await GameService.create(media, this.pendingEntry.key)
        this.entryTitle = ''; this.entryDeveloper = ''; this.pendingEntry = null
        await this.$router.push(`/games/${game.id}`)
      } catch (error) { this.error = errorMessage(error) }
      finally { this.busy = false }
    },
  },
}
</script>
<style src="../assets/styles/games.css"></style>
