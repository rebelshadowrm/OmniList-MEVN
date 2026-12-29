<template>
  <div class="game-page">
    <router-link to="/games">← Games</router-link>
    <p v-if="error" role="alert">{{ error }}</p><p v-if="message" role="status">{{ message }}</p>
    <p v-if="loading">Loading game…</p>
    <template v-if="game">
      <p v-if="game.workState === 'details-under-review'" role="status">
        Details needed<span v-if="game.missing?.length"> · Missing {{ game.missing.join(' and ') }}</span>
      </p>
      <header class="game-heading"><div><h1>{{ game.title.userPreferred }}</h1><p>{{ game.classifications.join(' · ') || 'Unclassified game' }} · OmniList {{ game.id }}</p></div><button :disabled="loading || busy" @click="load">Reload</button></header>
      <img v-if="game.adult === 'non-adult' && game.coverImage?.large?.startsWith('/api/catalog/artwork/')"
           class="game-cover" :src="game.coverImage.large + '?w=720'" :alt="game.title.userPreferred">
      <p v-if="game.developer || game.engine">{{ [game.developer,game.engine].filter(Boolean).join(' · ') }}</p>
      <p v-if="game.aliases?.length">Also known as {{ game.aliases.join(' · ') }}</p>
      <p class="game-description">{{ game.description || 'No description has been added yet.' }}</p>
      <p>OmniList rating: {{ game.communityRating.count ? `${game.communityRating.average.toFixed(1)} / 10 (${game.communityRating.count} ratings)` : 'Not rated yet' }}</p>
      <section class="game-panel">
        <div class="game-heading"><h2>Sources</h2><button v-if="loggedIn" :disabled="locked" @click="refresh">Check for updates</button></div>
        <article v-for="source in game.sources" :key="source.id" class="game-source">
          <h3><a :href="source.url" target="_blank" rel="noopener noreferrer">{{ source.source }} · {{ source.externalId }}</a></h3>
          <dl class="game-facts">
            <template v-if="source.metadata.currentVersion"><dt>Current version</dt><dd>{{ source.metadata.currentVersion }} <span v-if="source.source === 'F95'">· {{ compareVersion(source) }}</span></dd></template>
            <template v-if="source.metadata.status"><dt>Status</dt><dd>{{ source.metadata.status }}</dd></template>
            <template v-if="source.metadata.developer"><dt>Developer</dt><dd>{{ source.metadata.developer }}</dd></template>
            <template v-if="source.metadata.tags?.length"><dt>Tags</dt><dd>{{ source.metadata.tags.join(' · ') }}</dd></template>
            <template v-if="source.metadata.rating?.average != null"><dt>{{ source.source }} rating</dt><dd>{{ source.metadata.rating.average }} / {{ source.metadata.rating.scale }} ({{ source.metadata.rating.count }} votes)</dd></template>
            <template v-if="source.metadata.sourceUpdatedAt"><dt>Source update</dt><dd>{{ date(source.metadata.sourceUpdatedAt) }} (indexer observed)</dd></template>
            <template v-if="source.lastSuccessAt"><dt>Last successful check</dt><dd>{{ date(source.lastSuccessAt) }}{{ source.stale ? ' · May be out of date' : '' }}</dd></template>
          </dl>
          <p v-if="source.error">Refresh unavailable ({{ source.error.code }}). Saved metadata is retained.</p>
          <p v-else-if="!source.lastSuccessAt">{{ ['STEAM', 'ITCHIO'].includes(source.source) ? 'Storefront link' : 'Link saved; metadata has not been fetched.' }}</p>
        </article>
        <form v-if="loggedIn" class="game-toolbar" @submit.prevent="linkSource">
          <label>Additional source<select v-model="link.source"><option>VNDB</option><option>F95</option><option>STEAM</option><option>ITCHIO</option></select></label>
          <label>ID or URL<input v-model="link.externalId" required maxlength="500"></label><button :disabled="locked">{{ isAdmin ? 'Attach source' : 'Suggest source' }}</button>
        </form>
        <p v-if="loggedIn && !isAdmin">Source suggestions are reviewed before linking shared game records.</p>
      </section>
      <section class="game-panel">
        <h2>Your library</h2>
        <p v-if="!loggedIn"><router-link to="/login">Log in</router-link> to track this game.</p>
        <p v-else-if="stateLoading">{{ loading ? 'Loading your library…' : 'Reload to see your saved library entry.' }}</p>
        <template v-else>
          <p>Follow release updates independently of your play status. Clear the installed version when you uninstall. Your rating, play status, and progress note stay in your library.</p>
          <form class="game-state" @submit.prevent="save">
            <label>Play status<select v-model="draft.status"><option value="planning">Planning</option><option value="playing">Playing</option><option value="caught-up">Caught up</option><option value="completed">Completed</option><option value="on-hold">On hold</option><option value="dropped">Dropped</option></select></label>
            <label>Your rating<select v-model.number="draft.rating"><option :value="0">Unrated</option><option v-if="draft.rating > 0 && !Number.isInteger(draft.rating)" :value="draft.rating">{{ draft.rating }} / 10</option><option v-for="rating in 10" :key="rating" :value="rating">{{ rating }} / 10</option></select></label>
            <label>Progress (%)<input v-model.number="draft.progress" type="number" min="0" max="100" step="1" required></label>
            <label><input v-model="draft.following" type="checkbox"> Follow release updates</label>
            <fieldset v-for="version in versionFields" :key="version.key"><legend>{{ version.label }}</legend>
              <label>Version<input v-model="draft[version.key].value" maxlength="120"></label>
              <label>Source<select v-model="draft[version.key].sourceRecordId"><option value="">Unspecified</option><option v-for="source in game.sources" :key="source.id" :value="source.id">{{ source.source }} {{ source.externalId }}</option></select></label>
              <label>Channel (optional)<input v-model="draft[version.key].channel" maxlength="80" placeholder="Public, supporter…"></label>
              <label>Platform (optional)<input v-model="draft[version.key].platform" maxlength="80" placeholder="Windows, Linux…"></label>
            </fieldset>
            <label class="game-wide">Personal tags (comma separated)<input v-model="tags" maxlength="1830"></label>
            <label class="game-wide">Progress note (optional)<textarea v-model="draft.notes" rows="5" maxlength="10000"></textarea></label>
            <div class="game-toolbar game-wide"><button :disabled="locked || stateLoading">{{ saved ? 'Save changes' : 'Add to library' }}</button><button v-if="saved" type="button" :disabled="locked" @click="remove">Remove from library</button><button type="button" :disabled="locked" @click="toggleFavorite">{{ favorite ? 'Remove favorite' : 'Favorite' }}</button></div>
          </form>
        </template>
      </section>
      <section v-if="isAdmin" class="game-panel">
        <h2>Catalog editing</h2>
        <router-link :to="{name:'AdminPanel',query:{review:game.id}}">Review details or compare a duplicate</router-link>
        <form class="game-state" @submit.prevent="classify">
          <label><input v-model="editor.classifications" type="checkbox" value="VN"> Visual novel</label><label><input v-model="editor.classifications" type="checkbox" value="AVN"> Adult visual novel</label>
          <label>Content classification<select v-model="editor.adult"><option value="unknown">Unknown</option><option value="adult">Adult</option><option value="non-adult">Non-adult</option></select></label>
          <label>Title override<input v-model="editor.title" maxlength="500" placeholder="Use source title"></label>
          <label>Description override<textarea v-model="editor.description" maxlength="30000" rows="4" placeholder="Use source description"></textarea></label>
          <p v-if="game.workState === 'details-under-review'">The details flag clears when the entry has a title and description.</p>
          <button :disabled="locked">Save catalog changes</button>
        </form>
        <h3>Pending source suggestions</h3><p v-if="!suggestions.length">No pending suggestions.</p>
        <ul>
          <li v-for="suggestion in suggestions" :key="suggestion._id">
            <a :href="suggestion.url" target="_blank" rel="noopener noreferrer">{{ suggestion.source }} {{ suggestion.externalId }}</a>
            <span v-if="suggestion.title"> · {{ suggestion.title }}<template v-if="suggestion.developer"> · {{ suggestion.developer }}</template></span>
            <router-link v-if="suggestion.otherGameId" :to="'/games/' + suggestion.otherGameId">Compare existing page</router-link>
            <button v-else :disabled="locked" @click="acceptSuggestion(suggestion)">Attach this source</button>
          </li>
        </ul>
      </section>
      <MediaDiscussions section="discussions" :discussions="discussions" :subject="game.title.userPreferred" :subject-id="game.id" :entity-ref="game.entityRef" media-type="GAME" source="OMNILIST" :is-authenticated="loggedIn" />
      <MediaReviews section="reviews" :reviews="reviews" :subject="game.title.userPreferred" :subject-id="game.id" :entity-ref="game.entityRef" media-type="GAME" source="OMNILIST" :is-authenticated="loggedIn" />
    </template>
  </div>
</template>
<script>
import useUser from '../composables/user'
import GameService, {errorMessage} from '../services/GameService'
import ThreadService from '../services/ThreadService'
import MediaDiscussions from '../components/media/MediaDiscussions.vue'
import MediaReviews from '../components/media/MediaReviews.vue'
const emptyVersion = () => ({value: '', sourceRecordId: '', channel: '', platform: ''})
const versionFields = [{key: 'playedVersion', label: 'Played version'}, {key: 'installedVersion', label: 'Installed version'}, {key: 'savedVersion', label: 'Saved game version'}]
const versionsFrom = (state = {}) => Object.fromEntries(versionFields.map(({key}) => [key, {...emptyVersion(), ...state[key], sourceRecordId: state[key]?.sourceRecordId ?? ''}]))
const emptyState = () => ({status: 'planning', rating: 0, progress: 0, notes: '', following: false, ...versionsFrom()})
export default {
  components: {MediaDiscussions, MediaReviews},
  props: {id: String},
  setup() { const {getUser, getIsLoggedIn} = useUser(); return {session: getUser(), loggedIn: getIsLoggedIn()} },
  data: () => ({game: null, loading: false, busy: false, stale: false, stateLoading: false, error: '', message: '', draft: emptyState(), saved: false, favorite: false, tags: '', discussions: [], reviews: [], suggestions: [], link: {source: 'F95', externalId: ''}, editor: {classifications: [], adult: 'unknown', title: ''}, loadRun: 0, versionFields}),
  computed: {
    gameId() { return this.id ?? this.$route.params.id },
    isAdmin() { return this.session?.user?.role === 'ADMIN' },
    viewer() { return this.loggedIn ? this.session?.user?._id ?? true : false },
    locked() { return this.busy || this.loading || this.stale || this.game?.id !== this.gameId },
  },
  watch: {gameId() { this.load() }, viewer() { this.load() }},
  mounted() { this.load() },
  beforeUnmount() { ++this.loadRun },
  methods: {
    date(value) { return new Date(value).toLocaleString() },
    compareVersion(source) {
      const version = this.draft.installedVersion
      if (!version.value || version.sourceRecordId !== source.id || version.channel || version.platform) return 'Version comparison unknown'
      return version.value.trim() === source.metadata.currentVersion.trim() ? 'Matches entered installed version' : 'Different from entered installed version'
    },
    async load() {
      const run = ++this.loadRun, id = this.gameId
      this.busy = false; this.stale = false; this.message = ''; this.link = {source:'F95',externalId:''}
      this.suggestions = []; this.discussions = []; this.reviews = []; this.favorite = false
      this.loading = true; this.error = ''; this.game = null; this.saved = false; this.draft = emptyState(); this.tags = ''; this.stateLoading = true
      try {
        const game = await GameService.detail(id)
        if (run !== this.loadRun || this.gameId !== id) return
        // Let the route watcher load the canonical page before exposing any controls.
        if (game.id !== id) {
          const failure = await this.$router.replace({name:'Game', params:{id:game.id}, query:this.$route.query, hash:this.$route.hash})
          if (failure && run === this.loadRun) this.error = 'Could not open the current game page. Reload to try again.'
          return
        }
        this.game = game; this.editor = {classifications: [...game.classifications], adult: game.adult,
          title: game.provenance.title.manual ? game.title.userPreferred : '',
          description: game.provenance.description.manual ? game.description : ''}
        this.favorite = (this.session?.user?.userProfile?.favorites?.mediaFavorites ?? []).some(item => item.media?.entityRef?.key === game.entityRef.key)
        const results = await Promise.allSettled([ThreadService.getDiscussionsByMedia('GAME', id), ThreadService.getReviewsByMedia('GAME', id), this.loggedIn ? GameService.state(id) : null, this.isAdmin ? GameService.suggestions(id) : [], this.loggedIn ? GameService.favoriteState(id) : {favorite: false}])
        if (run !== this.loadRun || this.gameId !== id) return
        this.discussions = results[0].status === 'fulfilled' ? results[0].value : []
        this.reviews = results[1].status === 'fulfilled' ? results[1].value : []
        this.favorite = results[4].status === 'fulfilled' && results[4].value.favorite
        this.suggestions = results[3].status === 'fulfilled' ? results[3].value : []
        if (results[2].status === 'rejected') { this.error = errorMessage(results[2].reason); return }
        const state = results[2].value
        if (state) this.setState(state)
        const failure = results.find(result => result.status === 'rejected')
        if (failure) this.error = errorMessage(failure.reason)
        this.stateLoading = false
      } catch (error) { if (run === this.loadRun) this.error = errorMessage(error) }
      finally { if (run === this.loadRun) this.loading = false }
    },
    setState(state) {
      this.saved = true
      this.draft = {status: state.status, rating: Math.max(0, state.rating ?? 0), progress: Math.max(0, state.progress ?? 0), notes: state.notes ?? '', following: state.following ?? false, ...versionsFrom(state)}
      this.tags = (state.personalTags ?? []).join(', ')
    },
    async action(send, apply) {
      if (this.locked) return
      const run = this.loadRun, id = this.game.id
      const current = () => run === this.loadRun && id === this.gameId && id === this.game?.id
      this.busy = true; this.error = ''; this.message = ''
      try {
        const result = await send(id)
        if (current()) await apply(result, id, current)
      } catch (error) {
        if (!current()) return
        this.stale = error.response?.status === 409
        this.error = errorMessage(error) + (this.stale ? ' Reload this page before making more changes.' : '')
      } finally { if (run === this.loadRun) this.busy = false }
    },
    save() {
      if (this.stateLoading) return
      return this.action(id => GameService.save(id, {...this.draft,
        installedVersion: this.draft.installedVersion.value.trim() ? this.draft.installedVersion : null,
        personalTags: this.tags.split(',').map(tag => tag.trim()).filter(Boolean)}),
      state => { this.setState(state); this.message = 'Library saved.' })
    },
    remove() {
      return this.action(id => GameService.remove(id), () => {
        this.saved = false; this.draft = emptyState(); this.tags = ''; this.message = 'Removed from your library.'
      })
    },
    toggleFavorite() {
      return this.action(id => GameService.favorite(id, !this.favorite), result => {
        this.favorite = result.favorite; this.message = this.favorite ? 'Added to favorites.' : 'Removed from favorites.'
      })
    },
    refresh() {
      return this.action(id => GameService.refresh(id), result => { this.message = result.message })
    },
    linkSource() {
      const admin = this.isAdmin
      return this.action(id => GameService.link(id, {...this.link}, admin), (result,id) => {
        if (admin && result.id !== id) return this.load()
        if (admin) this.game = result
        this.link.externalId = ''
        this.message = admin ? 'Source attached.' : 'Source suggestion submitted.'
      })
    },
    acceptSuggestion(suggestion) {
      return this.action(id => GameService.link(id, {source: suggestion.source, externalId: suggestion.externalId}, true),
        async (game,id,current) => {
          if (game.id !== id) return this.load()
          this.game = game
          const suggestions = await GameService.suggestions(id)
          if (!current()) return
          this.suggestions = suggestions; this.message = 'Source attached.'
        })
    },
    classify() {
      return this.action(id => GameService.classify(id, this.editor), (game,id) => {
        if (game.id !== id) return this.load()
        this.game = game; this.editor.adult = game.adult; this.editor.classifications = [...game.classifications]
        this.message = 'Catalog changes saved.'
      })
    },
  },
}
</script>
<style src="../assets/styles/games.css"></style>
