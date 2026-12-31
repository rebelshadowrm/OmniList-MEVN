<template>
  <section>
    <header>
      <h1>{{ classification === 'VN' ? 'Visual novels' : 'Games' }}</h1>
      <label><input type="checkbox" v-model="includeAdult" @change="changeVisibility"> Include adult and unrated games (18+)</label>
    </header>
    <MediaBrowseControls :search="query" :sort-types="sortTypes" :sort-value="sort"
      :is-refreshing="loading" @search-change="query=$event" @sort-change="sort=$event" @apply-filters="applyFilters"
      supports-genre-filters :genres="genres" :included-genres="included" :excluded-genres="excluded"
      @cycle-genre="cycle" @isolate-genre="filter([$event],[])" @clear-genre-filters="filter([],[])" />
    <p v-if="saveError" role="alert">{{ saveError }}</p>
    <BrowseGrid v-if="results.length" :items="results" :more="!done && !paused && !error" v-slot="{items}">
      <BrowseItem v-for="game in items" :key="game.id" :id="game.id" :title="game.title.userPreferred"
        :entity-ref="game.entityRef" media-path="games" :img="game.coverImage?.large" :description="game.description"
        :score="game.averageScore" :genres="game.genres" :selected-genres="included" :excluded-genres="excluded"
        :progress-label="version(game) ? 'Version' : 'Developer'" :progress-value="version(game) || game.developer"
        active-status="playing" active-status-label="Playing" :is-logged-in="loggedIn" :list-item="library[game.id]"
        :is-adding="pending || saving.has(game.id)" @genre-clicked="cycle" @genre-isolated="filter([$event],[])"
        @quick-add="save(game,$event,true)" @list-entry-change="save(game,$event)" @remove-from-list="remove(game)" />
    </BrowseGrid>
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
import BrowseGrid from '../components/media/BrowseGrid.vue'
import BrowseMore from '../components/media/BrowseMore.vue'

function preview(row) {
  const m=row.metadata
  const id=row.source==='VNDB' ? row.externalId : row.source.toLowerCase()+'-'+row.externalId
  return {id,preview:row,title:{userPreferred:m.title},developer:m.developer,description:m.description,
    coverImage:{large:m.image},genres:[...new Set([...(m.genres || []),...(m.tags || [])])],
    averageScore:m.rating?.average!=null ? Math.round(100*m.rating.average/(m.rating.scale||100)) : null}
}
// Keep durable pages and distinct editions. Only cross-match previews by
// an explicit Steam app link, never by title or by the order they arrive.
function appendGames(results,items,term,sort){
  const ids=new Set(), sources=new Set(), linkedApps=new Set()
  function remember(game){
    ids.add(game.id)
    for(const row of game.preview ? [game.preview] : game.sources||[]){
      sources.add(row.source+':'+row.externalId)
      if(row.source==='IGDB' && row.metadata?.steamAppId) linkedApps.add(String(row.metadata.steamAppId))
    }
  }
  results.forEach(remember)
  const next=[]
  for(const game of [...items.filter(g=>!g.preview),...items.filter(g=>g.preview)]){
    const row=game.preview
    if(ids.has(game.id) || (row && sources.has(row.source+':'+row.externalId)))continue
    if(row?.source==='STEAM' && linkedApps.has(String(row.externalId)))continue
    if(row?.source==='IGDB' && sources.has('STEAM:'+row.metadata.steamAppId))continue
    next.push(game)
    remember(game)
  }
  const title=g=>g.title?.userPreferred || ''
  // With no search, lead with new store releases instead of a whole
  // page of recently imported titles. Saved editions still win duplicates.
  const store=g=>Number((g.preview ? [g.preview] : g.sources||[]).some(s=>s.source==='IGDB'||s.source==='STEAM'))
  const exact=g=>Number(!!term && title(g).toLowerCase()===term.toLowerCase())
  next.sort((a,b)=>exact(b)-exact(a) || (sort==='title' ? title(a).localeCompare(title(b))
    : sort==='score' ? (b.averageScore??-1)-(a.averageScore??-1) : term ? 0 : store(b)-store(a)))
  results.push(...next)
}

export default {
  components:{BrowseGrid,BrowseItem,MediaBrowseControls,BrowseMore},
  props:{classification:{type:String,default:'GAME'}},
  setup() {
    const {getUser,getIsLoggedIn}=useUser()
    return {session:getUser(),loggedIn:getIsLoggedIn()}
  },
  data:()=>({
    includeAdult:browseAdultGames() ?? includeAdultGames(),query:'',term:'',sort:'added',lastSort:'',
    sortTypes:[{name:'Recently added',value:'added'},{name:'Score',value:'score'},{name:'Title',value:'title'}],
    results:[],genres:[],included:[],excluded:[],pages:{},paused:false,done:false,loading:false,error:'',searchRun:0,
    igdbEnabled:false,pending:false,library:{},saving:new Set(),listRun:0,saveError:'',
  }),
  computed:{
    viewer(){return [this.session?.user?._id,this.session?.user?.showAdultGames].join(':')},
  },
  watch:{
    viewer(){
      setBrowseAdultGames()
      this.readLibrary()
      this.includeAdult=includeAdultGames()
      this.changeVisibility()
    },
    classification(){this.genres=[];this.filter([],[])},
    '$route.query.search'(value){this.query=typeof value==='string'?value:'';this.applyFilters()},
  },
  mounted(){
    if(typeof this.$route.query.search==='string') this.query=this.$route.query.search
    this.readLibrary()
    this.reset()
  },
  beforeUnmount(){this.searchRun++;this.listRun++},
  methods:{
    changeVisibility(){
      setBrowseAdultGames(this.includeAdult)
      this.genres=[]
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
      this.results=[];this.paused=false;this.done=false;this.loading=false
      this.pages=this.classification==='VN' ? {saved:1,VNDB:1} : {saved:1,IGDB:1,STEAM:1}
      return this.loadMore()
    },
    async discoverPage(provider,params,run){
      const query={...params,direct:true}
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
      const run=this.searchRun, pages=this.pages
      this.loading=true;this.error=''
      const params={search:this.term,includeAdult:this.includeAdult,sort:this.lastSort,genre:this.included,exclude:this.excluded}
      const failures=[]
      const fetchPage=async source=>{
        const page=pages[source]
        if(!page || run!==this.searchRun)return
        try{
          const data=source==='saved'
            ? await GameService.search({...params,page,cards:true,classification:this.classification})
            : await this.discoverPage(source,{...params,page},run)
          if(run!==this.searchRun)return
          pages[source]=data.more && page<1000 ? page+1 : 0
          return data
        }catch{
          failures.push(source)
        }
      }
      try{
        // Once the server has advertised IGDB, overlap it with the catalog on
        // filter changes and subsequent pages. VNDB remains a VN-only fallback.
        const early=this.classification==='GAME' && this.igdbEnabled ? fetchPage('IGDB') : null
        const saved=await fetchPage('saved')
        if(run!==this.searchRun)return
        const batches=[saved]
        if(this.classification==='VN'){
          if(!pages.saved || !saved) batches.push(await fetchPage('VNDB'))
        }else{
          if(saved)this.igdbEnabled=!!saved.igdb
          // Query both for searches (Steam may have an exact match). For
          // browsing, a full IGDB page needs no extra store request.
          const search=!!this.term || this.included.length>0 || this.excluded.length>0
          const primary=early || (!saved || saved.igdb ? fetchPage('IGDB') : null)
          const secondary=search ? fetchPage('STEAM') : null
          const response=await primary
          const igdb=saved && !saved.igdb ? null : response
          if(saved && !saved.igdb)pages.IGDB=0
          if(run!==this.searchRun)return
          batches.push(igdb)
          if(secondary || !igdb || igdb.results.length<20 || !pages.IGDB){
            batches.push(await (secondary || fetchPage('STEAM')))
          }
        }
        if(run!==this.searchRun)return
        const before=this.results.length
        const available=batches.filter(Boolean)
        const items=available.flatMap(data=>data.results.map(row=>row.id ? row : preview(row)))
        appendGames(this.results,items,this.term,this.lastSort)
        this.genres=[...new Set([...this.genres,...available.flatMap(data=>data.genres||[]),...items.flatMap(i=>i.genres||[])])].sort()
        this.done=!Object.values(pages).some(Boolean)
        this.paused=!this.done && this.results.length===before
        if(failures.length && (this.paused || !Object.keys(pages).some(key=>pages[key] && !failures.includes(key)))){
          this.error='Some games could not be loaded. Retry to check for more.'
        }
      }finally{if(run===this.searchRun)this.loading=false}
    },
    async readLibrary(){
      const run=++this.listRun
      this.library={};this.saveError='';this.pending=false
      if(!this.loggedIn || !this.session.user?._id)return
      this.pending=true
      try{
        const rows=await MediaListService.gameCardStates(this.session.user._id)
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
          Object.assign(game,{id,preview:null,sources:[{source,externalId,metadata}]})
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
header { display:flex; flex-wrap:wrap; gap:1.5rem; align-items:center; justify-content:space-between; margin:2rem 2rem 0; }
p { text-align:center; margin:1rem 2rem; }
</style>
