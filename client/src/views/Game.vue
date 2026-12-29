<template>
  <p v-if="error" role="alert">{{ error }}</p>
  <p v-if="message" role="status">{{ message }}</p>
  <p v-if="loading && !game" role="status">Loading game…</p>
  <MediaComponent v-if="game" :key="game.id" :data="media" :info="info"
                  :reviews="reviews" :discussions="discussions" :favorite="favorite" :added="saved">
    <template #actions>
      <router-link v-if="!loggedIn" class="list-button" to="/login">Log in to add</router-link>
      <button v-else-if="game.providerPreview" class="list-button" :disabled="locked" @click="enroll">Add to List</button>
      <template v-else>
        <button class="list-button" :disabled="locked || stateLoading" @click="$refs.edit.showModal()">
          {{ saved ? 'Edit my list' : 'Add to List' }}
          <small v-if="saved">{{ statuses[draft.status] }}{{ draft.rating ? ' · ' + draft.rating + '/10' : '' }}</small>
        </button>
        <button class="heart" :aria-pressed="favorite" :aria-label="favorite ? 'Remove favorite' : 'Favorite'"
                :disabled="locked || stateLoading" @click="toggleFavorite"><i class="fas fa-heart"></i></button>
      </template>
    </template>
    <template #tracking>
      <router-link v-if="isAdmin && !game.providerPreview" class="admin-link"
                   :to="{name:'AdminPanel',query:{review:game.id}}">Review catalog details</router-link>
      <p v-if="game.providerPreview">VNDB preview · Add this visual novel to your list to save it on OmniList.</p>
    </template>
  </MediaComponent>
  <dialog v-if="loggedIn && game && !game.providerPreview" ref="edit" :key="game.id" aria-labelledby="edit-game-title"
          @close="resetDraft" @cancel="busy && $event.preventDefault()">
    <form @submit.prevent="save">
      <h2 id="edit-game-title">{{ game.title.userPreferred }}</h2>
      <p v-if="error" role="alert">{{ error }}</p>
      <label>Play status
        <select v-model="draft.status"><option v-for="(label,key) in statuses" :key="key" :value="key">{{ label }}</option></select>
      </label>
      <label>Rating out of 10
        <input v-model.number="draft.rating" type="number" min="0" max="10" step="any" required>
        <small>0 means unrated</small>
      </label>
      <label>Progress (%)
        <input v-model.number="draft.progress" type="number" min="0" max="100" step="any" required>
      </label>
      <label>Played version <input v-model.trim="draft.playedVersion.value" maxlength="120"></label>
      <label class="wide"><input type="checkbox" v-model="draft.following"> Follow releases</label>
      <label class="wide">Private note<textarea v-model="draft.notes" rows="3" maxlength="10000"></textarea></label>
      <div class="wide buttons">
        <button v-if="saved" type="button" :disabled="locked" @click="remove">Remove from list</button>
        <button type="button" :disabled="busy" @click="$refs.edit.close()">Cancel</button>
        <button :disabled="locked || stateLoading">{{ saved ? 'Save changes' : 'Add to List' }}</button>
      </div>
    </form>
  </dialog>
</template>
<script>
import useUser from '../composables/user'
import GameService, {errorMessage} from '../services/GameService'
import ThreadService from '../services/ThreadService'
import MediaComponent from '../components/media/MediaComponent.vue'
const statuses = {planning:'Plan to play', playing:'Playing', 'caught-up':'Caught up', completed:'Completed', 'on-hold':'On hold', dropped:'Dropped'}
const emptyState = () => ({status:'planning',rating:0,progress:0,notes:'',following:false,playedVersion:{value:''}})
export default {
  components: {MediaComponent},
  props: {id: String},
  setup() { const {getUser, getIsLoggedIn} = useUser(); return {session: getUser(), loggedIn: getIsLoggedIn()} },
  data: () => ({game: null, loading: false, busy: false, stale: false, stateLoading: false, error: '', message: '', draft: emptyState(), saved: false, favorite: false, original: null, discussions: [], reviews: [], suggestions: [], loadRun: 0, statuses}),
  computed: {
    media() {
      const cover = this.game.coverImage?.large
      return {...this.game,mediaType:'GAME',bannerImage:cover, title:{english:this.game.title.userPreferred}}
    },
    info() {
      const game = this.game
      const rows = []
      const add = (title,...items) => {
        const values = items.filter(Boolean).map(value=>({value}))
        if (values.length) rows.push({title,values})
      }
      const sources = game.sources ?? []
      const metadata = sources.map(s=>s.metadata ?? {})
      const first = field => metadata.find(m=>m[field])?.[field]
      const vn = [...(game.classifications || []),game.kind].some(c=>['VN','AVN'].includes(c))
      add('Format', vn ? 'Visual novel' : 'Game')
      if (sources.length) rows.push({title:'Sources',values:sources.map(s=>({value:s.source+' · '+s.externalId,url:s.url}))})
      add('Developer',game.developer || first('developer'))
      add('Version',first('currentVersion'))
      add('Status',first('status'))
      add('Released',first('releaseDate'))
      add('Engine',game.engine)
      if (game.communityRating?.count) add('OmniList score',game.communityRating.average.toFixed(1)+' / 10')
      add('Other titles',...(game.aliases || []))
      add('Tags',...(first('tags') || []))
      return rows
    },
    gameId() { return this.id ?? this.$route.params.id },
    isAdmin() { return this.session?.user?.role === 'ADMIN' },
    viewer() { return this.loggedIn ? this.session?.user?._id ?? true : false },
    locked() { return this.busy || this.loading || this.stale || this.game?.id !== this.gameId },
  },
  watch: {gameId() { this.load() }, viewer() { this.load() }},
  mounted() { this.load() },
  beforeUnmount() { ++this.loadRun },
  methods: {
    enroll() {
      return this.action(id=>GameService.import('VNDB',id,this.game.title.userPreferred),
        result=>this.$router.replace({name:'Game',params:{id:result.id}}))
    },
    async load() {
      const run = ++this.loadRun, id = this.gameId
      this.busy = false; this.stale = false; this.message = ''
      this.suggestions = []; this.discussions = []; this.reviews = []; this.favorite = false
      this.loading = true; this.error = ''; this.game = null; this.saved = false; this.draft = emptyState(); this.original = null; this.stateLoading = true
      try {
        const game = await GameService.detail(id)
        if (run !== this.loadRun || this.gameId !== id) return
        // Let the route watcher load the canonical page before exposing any controls.
        if (game.id !== id) {
          const failure = await this.$router.replace({name:'Game', params:{id:game.id}, query:this.$route.query, hash:this.$route.hash})
          if (failure && run === this.loadRun) this.error = 'Could not open the current game page. Reload to try again.'
          return
        }
        this.game = game
        if (game.providerPreview) return
        this.favorite = (this.session?.user?.userProfile?.favorites?.mediaFavorites ?? []).some(item => item.media?.entityRef?.key === game.entityRef.key)
        // Reviews and moderation can arrive independently of list state.
        const current=()=>run===this.loadRun && this.gameId===id
        const populate=async (key,promise)=>{
          try {
            const rows=await promise
            if (current()) this[key]=rows ?? []
          } catch { /* An unavailable secondary section cannot block the list. */ }
        }
        void populate('reviews',ThreadService.getReviewsByMedia('GAME',id))
        void populate('discussions',ThreadService.getDiscussionsByMedia('GAME',id))
        if (this.isAdmin) void populate('suggestions',GameService.suggestions(id))
        if (this.loggedIn) {
          const [state,favorite] = await Promise.allSettled([GameService.state(id),GameService.favoriteState(id)])
          if (!current()) return
          if (state.status==='rejected') throw state.reason
          this.setState(state.value)
          if (favorite.status==='fulfilled') this.favorite=favorite.value.favorite
        }
        this.stateLoading=false
      } catch (error) { if (run === this.loadRun) this.error = errorMessage(error) }
      finally { if (run === this.loadRun) this.loading = false }
    },
    setState(state) {
      this.original = state
      this.saved = !!state
      this.resetDraft()
    },
    resetDraft() {
      const state = this.original
      this.draft = state ? {status:state.status,rating:Math.max(0,state.rating ?? 0),progress:Math.max(0,state.progress ?? 0),
        notes:state.notes ?? '',following:state.following ?? false,playedVersion:{value:state.playedVersion?.value ?? ''}} : emptyState()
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
      const {playedVersion,...fields} = this.draft
      // Do not resend untouched tracking fields or desktop installation data.
      const baseline = this.original ? {
        ...this.original, rating:Math.max(0,this.original.rating ?? 0), progress:Math.max(0,this.original.progress ?? 0),
        notes:this.original.notes ?? '', following:this.original.following ?? false,
      } : {}
      const patch = Object.fromEntries(Object.entries(fields).filter(([key,value])=>value!==baseline[key]))
      if (patch.rating === 0) patch.rating = null
      if (playedVersion.value !== (this.original?.playedVersion?.value ?? '')) patch.playedVersion = {...this.original?.playedVersion,...playedVersion}
      if (!Object.keys(patch).length) return this.$refs?.edit?.close()
      return this.action(id => GameService.save(id,patch), state => {
        this.setState(state); this.message = 'List saved.'; this.$refs?.edit?.close()
      })
    },
    remove() {
      return this.action(id => GameService.remove(id), () => {
        this.setState(null); this.message = 'Removed from your list.'; this.$refs?.edit?.close()
      })
    },
    toggleFavorite() {
      return this.action(id => GameService.favorite(id, !this.favorite), result => {
        this.favorite = result.favorite; this.message = this.favorite ? 'Added to favorites.' : 'Removed from favorites.'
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
  },
}
</script>

<style scoped>
.list-button, .heart, dialog button {
  padding: .4rem .75rem;
  background: var(--clr-btn-bg);
  color: var(--clr-btn);
  border: 1px solid var(--clr-border);
  border-radius: var(--radius-sm);
  cursor: pointer;
}
.list-button { grid-area: btn; text-align: center; align-self: start; }
.list-button small { display:block; }
.heart { grid-area: fav; justify-self: end; align-self: start; color: var(--clr-favorite); }
.heart[aria-pressed=true] { background: var(--clr-favorite); color: hsl(var(--clr-white-200)); }
.admin-link { color: var(--clr-primary-400); font-size: var(--txt-small); align-self: flex-start; }
dialog { margin:auto; padding:1.5rem; border:1px solid var(--clr-border); border-radius:var(--radius-sm); background:var(--clr-bg); color:var(--clr-text); width:min(92vw,32rem); }
dialog::backdrop { background:hsl(var(--clr-black-800) / .65); }
form { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:1rem; }
input:not([type=checkbox]), select, textarea { display:block; width:100%; background:var(--clr-bg); color:inherit; padding:.5rem; border:1px solid var(--clr-border); border-radius:var(--radius-xs); }
.wide, h2, p { grid-column:1/-1; overflow-wrap:anywhere; }
.buttons { display:flex; flex-wrap:wrap; gap:.5rem; justify-content:flex-end; }
button:disabled { opacity:.6; cursor:default; }
@media(max-width:30rem) {form {grid-template-columns:1fr;}}
</style>
