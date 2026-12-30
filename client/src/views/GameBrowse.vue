<template>
  <section>
    <header>
      <h1>{{ classification === 'VN' ? 'Visual novels' : 'Games' }}</h1>
      <label v-if="classification==='GAME'" class="catalog">Catalog
        <select v-model="catalog" @change="changeCatalog">
          <option value="all">OmniList + Steam</option>
          <option value="saved">OmniList</option>
          <option value="STEAM">Steam</option>
          <option v-if="hasIgdb" value="IGDB">IGDB</option>
        </select>
      </label>
      <label><input type="checkbox" v-model="includeAdult" @change="changeVisibility"> Include adult and unrated games (18+)</label>
    </header>
    <MediaBrowseControls :search="query" :sort-types="sortTypes" :sort-value="sort"
      :is-refreshing="loading" @search-change="query=$event" @sort-change="sort=$event" @apply-filters="applyFilters"
      supports-genre-filters :genres="genres" :included-genres="included" :excluded-genres="excluded"
      @cycle-genre="cycle" @isolate-genre="filter([$event],[])" @clear-genre-filters="filter([],[])" />
    <p v-if="saveError" role="alert">{{ saveError }}</p>
    <div v-if="results.length" class="browse-items">
      <template v-for="(game,index) in results" :key="game.id">
      <h2 v-if="catalog==='all' && game.preview && !results[index-1]?.preview">{{ provider === 'STEAM' ? 'Steam' : provider }}</h2>
      <BrowseItem :id="game.id" :title="game.title.userPreferred"
        :entity-ref="game.entityRef" media-path="games" :img="game.coverImage?.large" :description="game.description"
        :score="game.averageScore" :genres="game.genres" :selected-genres="included" :excluded-genres="excluded"
        :progress-label="version(game) ? 'Version' : 'Developer'" :progress-value="version(game) || game.developer"
        active-status="playing" active-status-label="Playing" :is-logged-in="loggedIn" :list-item="library[game.id]"
        :is-adding="pending || saving.has(game.id)" @genre-clicked="cycle" @genre-isolated="filter([$event],[])"
        @quick-add="save(game,$event,true)" @list-entry-change="save(game,$event)" @remove-from-list="remove(game)" />
      </template>
    </div>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-else-if="!results.length && !loading && done">No matches found.</p>
    <BrowseMore v-if="!done" :busy="loading" :automatic="!paused" :retry="!!error" @load="loadMore" />
  </section>
</template>
<script>
import useUser from '../composables/user'
import GameService, {errorMessage} from '../services/GameService'
import MediaListService from '../services/MediaListService'
import {includeAdultGames,browseAdultGames,setBrowseAdultGames} from '../utils/gameVisibility'
import BrowseItem from '../components/BrowseItem.vue'
import MediaBrowseControls from '../components/media/MediaBrowseControls.vue'
import BrowseMore from '../components/media/BrowseMore.vue'

function preview(row) {
  const m=row.metadata
  const id=row.source==='VNDB' ? row.externalId : row.source.toLowerCase()+'-'+row.externalId
  return {id,preview:row,title:{userPreferred:m.title},developer:m.developer,description:m.description,
    coverImage:{large:m.image},genres:[...new Set([...(m.genres || []),...(m.tags || [])])],
    averageScore:m.rating?.average!=null ? Math.round(100*m.rating.average/(m.rating.scale||100)) : null}
}
export default {
  components:{BrowseItem,MediaBrowseControls,BrowseMore},
  props:{classification:{type:String,default:'GAME'}},
  setup() {
    const {getUser,getIsLoggedIn}=useUser()
    return {session:getUser(),loggedIn:getIsLoggedIn()}
  },
  data:()=>({
    catalog:'all',hasIgdb:false,includeAdult:browseAdultGames() ?? includeAdultGames(),query:'',term:'',sort:'added',lastSort:'',
    sortTypes:[{name:'Recently added',value:'added'},{name:'Score',value:'score'},{name:'Title',value:'title'}],
    results:[],genres:[],included:[],excluded:[],page:1,paused:false,external:false,done:false,loading:false,error:'',searchRun:0,
    pending:false,library:{},saving:new Set(),listRun:0,saveError:'',
  }),
  computed:{
    viewer(){return [this.session?.user?._id,this.session?.user?.showAdultGames].join(':')},
    provider(){return this.classification==='VN'?'VNDB':this.catalog==='IGDB'?'IGDB':'STEAM'},
  },
  watch:{
    viewer(){
      setBrowseAdultGames()
      this.includeAdult=includeAdultGames()
      this.changeVisibility()
    },
    classification(){this.catalog='all';this.changeCatalog()},
    '$route.query.search'(value){this.query=typeof value==='string'?value:'';this.applyFilters()},
  },
  mounted(){
    if(typeof this.$route.query.search==='string') this.query=this.$route.query.search
    this.readLibrary()
    this.reset()
  },
  beforeUnmount(){this.searchRun++;this.listRun++},
  methods:{
    changeCatalog(){this.genres=[];this.filter([],[])},
    changeVisibility(){
      setBrowseAdultGames(this.includeAdult)
      this.genres=[]
      this.readLibrary()
      this.filter([],[])
    },
    version(game){return game.sources?.find(row=>row.metadata?.currentVersion)?.metadata.currentVersion},
    applyFilters(){
      if(this.query.trim()!==this.term || this.lastSort!==this.sort || this.error) this.reset()
    },
    cycle(genre){
      const positive=this.included.filter(g=>g!==genre), negative=this.excluded.filter(g=>g!==genre)
      if(this.included.includes(genre)) negative.push(genre)
      else if(!this.excluded.includes(genre)) positive.push(genre)
      this.filter(positive,negative)
    },
    filter(positive,negative){this.included=positive;this.excluded=negative;this.reset()},
    reset(){
      this.searchRun++
      this.term=this.query.trim()
      this.lastSort=this.sort
      this.results=[];this.paused=false;this.external=['STEAM','IGDB'].includes(this.catalog);this.done=false;this.page=1;this.loading=false
      return this.loadMore()
    },
    async discoverPage(params,run){
      const provider=this.provider
      const query={...params,direct:this.catalog!=='all'}
      try{return await GameService.discoverGames(provider,query)}
      catch(error){
        // A second search can land inside the shared three-second provider budget.
        const seconds=Number(error.response?.headers?.['retry-after'])
        if(error.response?.status!==429 || !(seconds>0 && seconds<=3))throw error
        await new Promise(resolve=>setTimeout(resolve,seconds*1000))
        if(run!==this.searchRun)return
        return GameService.discoverGames(provider,query)
      }
    },
    async loadMore(){
      if(this.loading || this.done)return
      const run=this.searchRun
      this.loading=true;this.error=''
      try{
        const params={search:this.term,includeAdult:this.includeAdult,page:this.page,sort:this.lastSort,genre:this.included,exclude:this.excluded}
        const data=this.external ? await this.discoverPage(params,run)
          : await GameService.search({...params,classification:this.classification})
        if(run!==this.searchRun)return
        if(!this.external)this.hasIgdb=!!data.igdb
        const known=new Set(this.results.flatMap(g=>(g.sources||[]).map(s=>s.source+':'+s.externalId)))
        const items=this.external ? data.results.filter(r=>!known.has(r.source+':'+r.externalId)).map(row=>row.catalogEntityId ? row : preview(row)) : data.results
        const priorCount=this.results.length
        const ids=new Set(this.results.map(g=>g.id))
        for(const item of items) if(!ids.has(item.id)){this.results.push(item);ids.add(item.id)}
        this.genres=[...new Set([...this.genres,...(data.genres||[]),...items.flatMap(i=>i.genres||[])])].sort()
        this.paused=this.external && this.results.length===priorCount && !!data.more
        if(data.more) this.page++
        else if(!this.external && this.catalog!=='saved'){
          this.external=true;this.page=1
          if(!this.results.length){
            this.loading=false
            return await this.loadMore()
          }
        }
        else this.done=true
      }catch(e){if(run===this.searchRun)this.error=this.external ? 'Could not load more games from '+this.provider+'.' : errorMessage(e)}
      finally{if(run===this.searchRun)this.loading=false}
    },
    async readLibrary(){
      const run=++this.listRun
      this.library={};this.saveError='';this.pending=false
      if(!this.loggedIn || !this.session.user?._id)return
      this.pending=true
      try{
        const rows=await MediaListService.getUserMediaList(this.session.user._id,'GAME',this.includeAdult)
        if(run===this.listRun)this.library=Object.fromEntries(rows.map(r=>[r.catalogEntityId||r.externalId,r]))
      }catch{if(run===this.listRun)this.saveError='List status unavailable. Existing entries will be checked before adding.'}
      finally{if(run===this.listRun)this.pending=false}
    },
    async save(game,patch,add=false){
      const run=this.listRun, key=game.id
      if(this.pending || this.saving.has(key))return
      this.saving.add(key);this.saveError=''
      try{
        let id=key
        if(game.preview){
          const {source,externalId,metadata}=game.preview
          const result=await GameService.import(source,externalId,metadata.title)
          if(run!==this.listRun)return
          id=result.id
          this.saving.add(id)
          Object.assign(game,{id,preview:null,sources:[{source,externalId}]})
        }
        let current=add ? await GameService.state(id) : null
        if(run!==this.listRun)return
        if(!current || (id!==key && current.status==='planning' && patch.status!=='planning')){
          current=await GameService.save(id,{status:patch.status})
        }
        if(run===this.listRun)this.library[id]=current
      }catch(e){if(run===this.listRun)this.saveError=errorMessage(e)}
      finally{this.saving.delete(key);this.saving.delete(game.id)}
    },
    async remove(game){
      if(!this.library[game.id] || this.saving.has(game.id))return
      const run=this.listRun
      this.saving.add(game.id)
      try{
        await GameService.remove(game.id)
        if(run===this.listRun)delete this.library[game.id]
      }catch(e){if(run===this.listRun)this.saveError=errorMessage(e)}
      finally{this.saving.delete(game.id)}
    },
  },
}
</script>
<style scoped>
header, .browse-items { display:flex; flex-wrap:wrap; gap:1.5rem; justify-content:center; margin:2rem; }
header { align-items:center; justify-content:space-between; margin-bottom:0; }
.catalog { display:flex; align-items:center; gap:.6rem; margin-inline-start:auto; }
.catalog select { font:inherit; max-width:100%; padding:.4rem .6rem; }
@media(max-width:640px){.catalog {margin-inline-start:0}}
h2 {flex: 1 0 100%; text-align:center; font-size:var(--txt-med)}
p { text-align:center; margin:1rem 2rem; }
</style>
