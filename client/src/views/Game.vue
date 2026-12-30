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
        <TrackingControls class="game-tracking" :media="gameConfig" :entry="saved" :draft="draft"
          :saving="locked" :loading="stateLoading && !error" :load-error="stateLoading && !!error" :dirty="dirty"
          @save="save" @remove="remove" @reset="resetDraft">
          <button v-if="stateLoading && error" type="button" @click="load">Check list again</button>
        </TrackingControls>
        <button class="heart" :aria-pressed="favorite" :aria-label="favorite ? 'Remove favorite' : 'Favorite'"
                :disabled="locked || stateLoading" @click="toggleFavorite"><i class="fas fa-heart"></i></button>
      </template>
    </template>
    <template #tracking>
      <router-link v-if="isAdmin && !game.providerPreview" class="admin-link"
                   :to="{name:'AdminPanel',query:{review:game.id}}">Review catalog details</router-link>
      <p v-if="game.providerPreview">{{ game.source }} preview · Add this game to your list to save it on OmniList.</p>
    </template>
  </MediaComponent>
</template>
<script>
import useUser from '../composables/user'
import GameService, {errorMessage} from '../services/GameService'
import ThreadService from '../services/ThreadService'
import MediaComponent from '../components/media/MediaComponent.vue'
import {mediaConfig} from '../config/mediaTypes'
import TrackingControls from '../components/media/TrackingControls.vue'
const emptyState = () => ({status:'planning',rating:''})
export default {
  components: {MediaComponent,TrackingControls},
  props: {id: String},
  setup() { const {getUser, getIsLoggedIn} = useUser(); return {session: getUser(), loggedIn: getIsLoggedIn()} },
  data: () => ({game: null, loading: false, busy: false, stale: false, stateLoading: false, error: '', message: '', draft: emptyState(), saved: false, favorite: false, original: null, discussions: [], reviews: [], suggestions: [], loadRun: 0}),
  computed: {
    gameConfig(){return mediaConfig('GAME')},
    dirty(){return this.draft.status!==this.original?.status || this.draft.rating!==(this.original?.rating>0?this.original.rating:'')},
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
      add('Platforms',...new Set(metadata.flatMap(m=>m.platforms || [])))
      add('Version',first('currentVersion'))
      add('Status',first('status'))
      add('Released',first('releaseDate'))
      add('Engine',game.engine)
      if (game.communityRating?.count) add('OmniList score',game.communityRating.average.toFixed(1)+' / 10')
      for (const source of sources) {
        const rating=source.metadata?.rating
        if (rating?.average!=null && rating.scale) add(source.source+' score',rating.average+' / '+rating.scale)
      }
      add('Other titles',...(game.aliases || []))
      add('Tags',...new Set([...(game.genres||[]),...metadata.flatMap(m=>[...(m.tags||[]),...(m.genres||[])])]))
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
      return this.action(id=>GameService.import(this.game.source,id.replace(/^(steam|igdb)-/,''),this.game.title.userPreferred),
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
      this.draft = state ? {status:state.status,rating:state.rating>0?state.rating:''} : emptyState()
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
      if (this.stateLoading || this.draft.status==='remove') return
      const patch={}
      if(this.original?.status!==this.draft.status)patch.status=this.draft.status
      if((this.original?.rating>0?this.original.rating:'')!==this.draft.rating)patch.rating=this.draft.rating || null
      if(!Object.keys(patch).length)return
      return this.action(id => GameService.save(id,patch), state => {
        this.setState(state); this.message = 'List saved.'
      })
    },
    remove() {
      return this.action(id => GameService.remove(id), () => {
        this.setState(null); this.message = 'Removed from your list.'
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
.list-button, .heart {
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
.game-tracking {grid-area:btn;grid-column-end:-1;align-self:start}
.heart {z-index:1;padding:.35rem .5rem}
</style>
