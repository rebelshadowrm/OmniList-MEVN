<template>
  <section class="games">
    <header>
      <h1>{{ classification ? 'Visual novels' : 'Games' }}</h1>
      <label>
        <input type="checkbox" v-model="includeAdult" @change="changeVisibility">
        Include adult and unrated games (18+)
      </label>
    </header>
    <MediaBrowseControls :search="query" :sort-types="sortTypes" :sort-value="sort"
      :is-refreshing="loading" @search-change="query=$event" @sort-change="sort=$event" @apply-filters="applyFilters" />
    <p v-if="loading" role="status">Loading…</p>
    <p v-else-if="error" role="alert">{{ error }}</p>
    <template v-else>
      <p v-if="hidden">Matching games are hidden by your age filter. You can change it above or set a default in your profile settings.</p>
      <p v-else-if="!results.length && !candidates.length && !discovering">No matches in this catalog.</p>
      <div v-if="results.length" class="browse-items">
        <BrowseItem v-for="game in results" :key="game.id" :id="game.id" :title="game.title.userPreferred"
          :work-id="game.id" :entity-ref="game.entityRef" media-path="games" :img="game.coverImage?.large"
          :description="game.description" :is-logged-in="loggedIn" :score="score(game)"
          :progress-label="version(game) ? 'Version' : 'Developer'" :progress-value="version(game) || game.developer" />
      </div>
      <nav v-if="page>1 || more" aria-label="Catalog pages">
        <button :disabled="page===1" @click="searchCatalog(page-1)">Previous</button>
        <span>Page {{ page }}</span>
        <button :disabled="!more" @click="searchCatalog(page+1)">Next</button>
      </nav>
      <template v-if="!more">
        <h2 v-if="candidates.length">More visual novels from VNDB</h2>
        <p v-if="discovering" role="status">Searching VNDB…</p>
        <p v-if="discoveryError" role="alert">{{ discoveryError }}</p>
        <div v-if="candidates.length" class="browse-items">
          <BrowseItem v-for="row in candidates" :id="row.externalId" :key="row.externalId" :work-id="row.externalId"
            :title="row.metadata.title" :description="row.metadata.description" :is-logged-in="loggedIn"
            media-path="games" :img="row.metadata.image" :score="row.metadata.rating?.average" progress-label="Developer" :progress-value="row.metadata.developer" />
        </div>
        <nav v-if="discoveryPage>1 || discoveryMore" aria-label="VNDB pages">
          <button :disabled="discovering || discoveryPage===1" @click="discover(discoveryPage-1)">Previous</button>
          <span>VNDB · {{ discoveryPage }}</span>
          <button :disabled="discovering || !discoveryMore" @click="discover(discoveryPage+1)">Next</button>
        </nav>
      </template>
    </template>
  </section>
</template>

<script>
import useUser from '../composables/user'
import GameService, {errorMessage} from '../services/GameService'
import {includeAdultGames,browseAdultGames,setBrowseAdultGames} from '../utils/gameVisibility'
import BrowseItem from '../components/BrowseItem.vue'
import MediaBrowseControls from '../components/media/MediaBrowseControls.vue'

export default {
  components:{BrowseItem,MediaBrowseControls},
  props:{classification:String},
  setup() {
    const {getUser,getIsLoggedIn}=useUser()
    return {session:getUser(),loggedIn:getIsLoggedIn()}
  },
  data:()=>({
    includeAdult:browseAdultGames() ?? includeAdultGames(), query:'',term:'',sort:'recent',lastSort:'',
    sortTypes:[{name:'Recently updated',value:'recent'},{name:'Title',value:'title'}],
    results:[],hidden:false,page:1,more:false,loading:false,error:'',searchRun:0,
    candidates:[],discovering:false,discoveryPage:1,discoveryMore:false,discoveryError:'',
  }),
  computed:{
    viewer(){return [this.session?.user?._id,this.session?.user?.showAdultGames].join(':')},
  },
  watch:{
    viewer(){
      setBrowseAdultGames()
      this.includeAdult=includeAdultGames()
      this.searchCatalog(1)
    },
    classification(){this.searchCatalog(1)},
    '$route.query.search'(value){
      this.query=typeof value==='string' ? value : ''
      this.applyFilters()
    },
  },
  mounted(){
    if(typeof this.$route.query.search==='string') this.query=this.$route.query.search
    this.searchCatalog(1)
  },
  beforeUnmount(){this.searchRun++},
  methods:{
    changeVisibility(){
      setBrowseAdultGames(this.includeAdult)
      this.searchCatalog(1)
    },
    version(game){return game.sources?.find(row=>row.metadata?.currentVersion)?.metadata.currentVersion},
    score(game){
      const rating=game.sources?.find(row=>row.metadata?.rating?.average!=null)?.metadata.rating
      return rating?.scale ? Math.round(100*rating.average/rating.scale) : undefined
    },
    applyFilters(){
      if(this.query.trim()===this.term && this.lastSort===this.sort && !this.error) return
      this.searchCatalog(1)
    },
    async searchCatalog(page){
      const run=++this.searchRun
      this.term=this.query.trim()
      this.lastSort=this.sort
      this.results=[];this.candidates=[];this.hidden=false;this.discoveryMore=false;this.discoveryPage=1
      this.loading=true;this.error='';this.discovering=false;this.discoveryError=''
      try{
        const data=await GameService.search({search:this.term,classification:this.classification || undefined,includeAdult:this.includeAdult,page,sort:this.sort})
        if(run!==this.searchRun)return
        this.page=page;this.more=data.more;this.results=data.results;this.hidden=data.hidden
        if(!this.more && (this.term || !this.results.length)) void this.discover(1)
      }catch(e){if(run===this.searchRun)this.error=errorMessage(e)}
      finally{if(run===this.searchRun)this.loading=false}
    },
    async discover(page){
      const run=this.searchRun
      this.discovering=true;this.discoveryError=''
      try{
        const data=await GameService.browseVndb(this.term,page,this.includeAdult)
        if(run!==this.searchRun)return
        const existing=new Set(this.results.flatMap(g=>g.sources.filter(s=>s.source==='VNDB').map(s=>s.externalId)))
        this.candidates=data.results.filter(row=>!existing.has(row.externalId))
        this.discoveryPage=page;this.discoveryMore=data.more
      }catch{if(run===this.searchRun)this.discoveryError='VNDB is unavailable. OmniList results are still shown.'}
      finally{if(run===this.searchRun)this.discovering=false}
    },
  },
}
</script>
<style scoped>
header, nav, .browse-items { display:flex; flex-wrap:wrap; align-items:center; gap:1.5rem; justify-content:center; margin:2rem; }
header { justify-content:space-between; margin-bottom:0; }
.games > p, h2 { text-align:center; margin:1rem 2rem; }
nav button { background:var(--clr-btn-bg); color:var(--clr-btn); border:1px solid var(--clr-border); border-radius:var(--radius-sm); padding:.5rem 1rem; cursor:pointer; }
nav button:disabled { opacity:.5; cursor:default; }
</style>
