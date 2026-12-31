<template>
  <div v-if="loading" class="loading" role="status">
    <h2>Loading...</h2>
  </div>
  <div v-else-if="failed" class="no-content" role="status">
    <h2>Profile list unavailable.</h2>
  </div>
  <div v-else class="loaded">
    <ProfileNav label="List media types" :sections="mediaTabs" :active="medium" :wrap="compact"
                @active="setFilter('medium', $event)"/>
    <ProfileNav label="List status" :sections="statusTabs" :active="status" :wrap="compact"
                @active="setFilter('status', $event)"/>
    <div class="list-tools">
      <label class="find">Search this list
        <input v-model.trim="query" type="search" placeholder="Title or genre">
      </label>
      <label for="profile-list-sort">Sort
      <select id="profile-list-sort" :value="sort" @change="setFilter('sort', $event.target.value)">
        <option value="title">Title A–Z</option>
        <option value="title-desc">Title Z–A</option>
        <option value="progress">Progress high to low</option>
        <option value="progress-asc">Progress low to high</option>
        <option value="rating">Rating high to low</option>
        <option value="rating-asc">Rating low to high</option>
        <option v-if="medium === 'all'" value="type">Type A–Z</option>
        <option v-if="medium === 'all'" value="type-desc">Type Z–A</option>
      </select>
      </label>
      <details class="filters">
        <summary>Filters{{ rating !== 'any' || secondary || withTotal ? ' •' : '' }}</summary>
        <div>
          <label>Rating
            <select :value="rating" @change="setFilter('rating',$event.target.value)">
              <option value="any">Any rating</option>
              <option value="unrated">Unrated</option>
              <option value="rated">Rated</option>
              <option v-for="n in 10" :key="n" :value="(11-n)+'-plus'">{{ 11-n }} or higher</option>
              <option v-if="/^\d+$/.test(rating)" :value="rating">Exactly {{ rating }}</option>
            </select>
          </label>
          <label>Then sort by
            <select v-model="secondary">
              <option value="">Title A–Z</option>
              <option value="rating">Highest rating</option>
              <option value="progress">Most progress</option>
              <option value="title-desc">Title Z–A</option>
            </select>
          </label>
          <label v-if="['manga','anime','tv','book'].includes(medium)" class="known">
            <input v-model="withTotal" type="checkbox"> Has a known total
          </label>
        </div>
      </details>
      <GenreFilterSelect v-if="medium !== 'all' && genreOptions.length" :key="medium"
                         label="Tags and genres" placeholder="Search visible tags and genres"
                         :options="genreOptions" :included="genres"
                         @genre-clicked="toggleGenre" @genre-isolated="genres = [$event]" @clear="genres = []"/>
    </div>
    <small v-if="busy" class="total" role="status">Loading titles…</small>
    <small v-else-if="pageFailed" class="total" role="alert">Unable to load titles.
      <button type="button" @click="loadPage(page + 1)">Retry</button>
    </small>
    <small v-else class="total" role="status">{{ count.toLocaleString() }} {{ count === 1 ? 'title' : 'titles' }}</small>
    <div v-if="!filtered.length && !busy && !pageFailed" class="no-content">
      <h2>{{ username || rows.length ? 'No entries match these filters.' : 'No visible list entries.' }}</h2>
    </div>
    <template v-else-if="filtered.length">
      <ListComponent :media-list="username ? filtered : filtered.slice(0, limit)" :profile-owner-id="ownerId" :compact="compact"
                     :show-type="medium === 'all'" profile-list show-status :sort="sort" @sort="sortBy"/>
      <button v-if="username && result?.more && !pageFailed" type="button" :disabled="busy" @click="loadPage(page+1)">
        Show more ({{ filtered.length }} of {{ count }})
      </button>
      <button v-else-if="!username && limit < filtered.length" type="button" @click="limit += 100">
        Show more ({{ limit }} of {{ filtered.length }})
      </button>
    </template>
  </div>
</template>

<script>
import {axiosAuth} from '../../axiosInterceptor'
import {includeAdultGames} from '../../utils/gameVisibility'
import GenreFilterSelect from "../GenreFilterSelect.vue";
import ListComponent from "../ListComponent.vue";
import ProfileNav from "./ProfileNav.vue";
const tabs = [
  ['all', 'All'], ['anime', 'Anime'], ['manga', 'Manga'], ['book', 'Books'],
  ['game', 'Games'], ['tv', 'TV'], ['movie', 'Movies'], ['vn', 'Visual novels'],
]
const statusGroups = [
  ['planning', 'Planning', ['planning']],
  ['watching', 'In Progress', ['watching', 'reading', 'playing', 'repeating']],
  ['caught-up', 'Caught up', ['caught-up']],
  ['completed', 'Completed', ['completed']],
  ['on-hold', 'On Hold', ['on-hold', 'paused']],
  ['dropped', 'Dropped', ['dropped']],
]
const alternateSort = {title: 'title-desc', type: 'type-desc', progress: 'progress-asc', rating: 'rating-asc'}
const allowedSorts = [...Object.keys(alternateSort), ...Object.values(alternateSort)]
const allowedRatings = ['any','rated','unrated',...Array.from({length:10},(_,i)=>(i+1)+'-plus'), ...Array.from({length:10},(_,i)=>String(i+1))]
const mangaKinds = new Set(['MANGA', 'MANHWA', 'MANHUA', 'WEBCOMIC'])
const titles = new Intl.Collator(undefined, {sensitivity: 'base', numeric: true})

function matchesMedium(row, medium) {
  if (medium === 'all') return true
  if (medium === 'manga') return mangaKinds.has(row.mediaType)
  if (medium === 'vn') return row.classifications?.some(kind => ['VN','AVN'].includes(kind))
  if (medium==='game' && matchesMedium(row,'vn')) return false
  return row.mediaType.toLowerCase() === medium
}

function groupId(status) {
  return statusGroups.find(([, , statuses]) => statuses.includes(status))?.[0] ?? 'other'
}

const linkOptions = [['all','All games'],['complete','Linked with data'],['review','Linked without data']]
const sourceOptions = [['all','Any source'],['f95','Only F95'],['vndb','Only VNDB'],['both','F95 and VNDB'],
  ['neither','Neither provider'],['no-f95','Missing F95'],['no-vndb','Missing VNDB']]
function matchesLinks(row, key) {
  const info = row.gameLinks
  if (key === 'all') return true
  if (!info) return false
  return {complete:!info.review, review:info.review, f95:info.f95 && !info.vndb, vndb:info.vndb && !info.f95, 'no-f95':!info.f95, 'no-vndb':!info.vndb,
    neither:!info.f95 && !info.vndb, both:info.f95 && info.vndb}[key]
}

function sortValue(row, key) {
  const value = Number(row[key] ?? -1)
  if (!Number.isFinite(value) || value < 0 || (key === 'rating' && value === 0)) return null
  return value
}

export default {
  name: 'ProfileMediaList',
  components: {GenreFilterSelect, ListComponent, ProfileNav},
  props: {
    username: String,
    rows: {type: Array, default:()=>[]},
    ownerId: String,
    loading: Boolean,
    failed: Boolean,
    compact: Boolean,
  },
  data: () => ({query:'',genres:[],limit:100,secondary:'',withTotal:false,
    result:null,page:0,busy:false,pageFailed:false,sequence:0,timer:null,request:null}),
  beforeUnmount(){this.cancel()},
  computed: {
    pageFilters(){
      if(!this.username || this.loading || this.failed)return null
      return {medium:this.medium,status:this.status,rating:this.rating,links:this.links,source:this.source,
        sort:this.sort,secondary:this.secondary,search:this.query,withTotal:this.withTotal,
        genre:this.genres,includeAdult:includeAdultGames()}
    },
    count(){return this.username ? this.result?.count ?? 0 : this.filtered.length},
    medium() {
      const value = this.$route.query.medium
      if (value === 'avn') return 'vn'
      return tabs.some(([id]) => id === value) ? value : 'all'
    },
    gameMedium() { return ['game','vn','avn'].includes(this.medium) },
    links() {
      const key = this.$route.query.links
      return this.ownerId && this.gameMedium && linkOptions.some(([id]) => id === key) ? key : 'all'
    },
    source() {
      // Keep old links to the provider filters working.
      const key = this.$route.query.source ?? this.$route.query.links
      return this.ownerId && this.gameMedium && sourceOptions.some(([id]) => id === key) ? key : 'all'
    },
    sort() {
      const value = this.$route.query.sort
      return !(this.medium !== 'all' && value?.startsWith?.('type')) && allowedSorts.includes(value) ? value : 'title'
    },
    rating() {
      const value = this.$route.query.rating
      return allowedRatings.includes(value) ? value : 'any'
    },
    mediaTabs() {
      if(this.username)return tabs
      return tabs.filter(([id]) => !['vn', 'avn'].includes(id) || this.medium === id ||
        this.rows.some(row => matchesMedium(row, id)))
    },
    scopedRows() {
      const normalize = text => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
      const search = normalize(this.query)
      return this.rows.filter(row => matchesMedium(row, this.medium) && (!search ||
        [row.title, ...(row.genres ?? [])].some(text => typeof text === 'string' && normalize(text).includes(search))))
    },
    genreOptions() {
      if(this.username)return this.result?.genres ?? []
      return this.medium === 'all' ? [] : [...new Set(this.scopedRows.flatMap(row => row.genres ?? []))]
    },
    matching() {
      return this.filteredByRating.filter(row => matchesLinks(row, this.links) && matchesLinks(row,this.source))
    },
    filteredByRating() {
      const tags = this.genres.filter(tag => this.genreOptions.includes(tag))
      return this.scopedRows.filter(row => {
        const score = Number(row.rating)
        if(this.withTotal && !(row.progressTotal>0))return false
        const ratingMatches = this.rating==='any' || (this.rating==='unrated' ? !(score>0) :
          this.rating==='rated' ? score>0 : this.rating.endsWith('-plus') ?
            score>=parseInt(this.rating,10) && score<=10 : score===Number(this.rating))
        return ratingMatches && tags.every(tag => row.genres?.includes(tag))
      })
    },
    statusTabs() {
      const available=this.username ? this.result?.statuses??[] : this.matching.map(row=>row.status)
      const ids = new Set(available.map(groupId))
      return [['all', 'All statuses'], ...[...statusGroups, ['other', 'Other']]
        .filter(([id]) => ids.has(id) || id === this.status).map(([id, label]) => [id, label])]
    },
    status() {
      const id = this.$route.query.status
      if (id === 'other') return id
      return statusGroups.find(([, , statuses]) => statuses.includes(id))?.[0] ?? 'all'
    },
    filtered() {
      if(this.username)return this.result?.rows ?? []
      const rows = this.matching.filter(row => this.status === 'all' || groupId(row.status) === this.status)
      const [key, direction] = this.sort.split('-')
      return rows.sort((a, b) => {
        if (key === 'progress' || key === 'rating') {
          const left = sortValue(a, key), right = sortValue(b, key)
          if (left !== right) {
            if (left === null) return 1
            if (right === null) return -1
            return direction === 'asc' ? left - right : right - left
          }
        }
        if (key === 'type') {
          const byType = titles.compare(a.mediaType, b.mediaType)
          if (byType) return direction === 'desc' ? -byType : byType
        }
        if(key!=='title' && this.secondary && key!==this.secondary && this.secondary!=='title-desc'){
          const difference=(sortValue(b,this.secondary) ?? -1)-(sortValue(a,this.secondary) ?? -1)
          if(difference)return difference
        }
        return titles.compare(a.title, b.title) * ((key==='title'?this.sort:this.secondary) === 'title-desc' ? -1 : 1)
      })
    },
  },
  watch: {
    pageFilters:{
      immediate:true,
      handler(filters,prior){
        this.cancel()
        this.page=0
        if(this.result)this.result={...this.result,rows:[],more:false}
        this.pageFailed=false
        if(!filters){this.result=null;return}
        this.busy=true
        if(prior && filters.search!==prior.search)this.timer=setTimeout(()=>this.loadPage(1),250)
        else this.loadPage(1)
      },
    },
    query() { this.limit = 100 },
    sort() { this.limit = 100 },
    status() { this.limit = 100 },
    rating() { this.limit = 100 },
    links() { this.limit = 100 },
    source() { this.limit = 100 },
    genres() { this.limit = 100 },
    medium() { this.genres = []; this.withTotal=false },
    secondary(){this.limit=100},
    withTotal(){this.limit=100},
    rows() { this.genres = [] },
  },
  methods: {
    cancel(){
      this.sequence++
      clearTimeout(this.timer)
      this.request?.abort()
      this.request=null
    },
    async loadPage(page){
      const filters=this.pageFilters
      if(!filters)return
      const sequence=++this.sequence
      this.request=new AbortController()
      this.busy=true
      this.pageFailed=false
      try{
        const {data}=await axiosAuth.get('/api/profile/'+encodeURIComponent(this.username),
          {params:{...filters,page},signal:this.request.signal})
        if(sequence!==this.sequence)return
        if((data.isOwner ? data.profile._id : null)!==(this.ownerId??null))throw new Error('Account changed')
        if(page>1){
          const seen=new Set(this.result.rows.map(row=>row._id))
          data.rows=this.result.rows.concat(data.rows.filter(row=>!seen.has(row._id)))
        }
        this.result=data
        this.page=page
      }catch{
        if(sequence===this.sequence)this.pageFailed=true
      }finally{
        if(sequence===this.sequence){this.busy=false;this.request=null}
      }
    },
    sortBy(key) {
      this.setFilter('sort', this.sort === key ? alternateSort[key] : key)
    },
    setFilter(key, value) {
      const filters = {medium: this.medium, sort: this.sort, rating: this.rating, status: this.status, links:this.links, source:this.source, [key]: value}
      if (key === 'medium') {
        filters.status = 'all'
        if (filters.sort.startsWith('type')) filters.sort = 'title'
      }
      this.$router.replace({query: {
        section: 'list',
        ...(filters.medium !== 'all' && {medium: filters.medium}),
        ...(filters.sort !== 'title' && {sort: filters.sort}),
        ...(filters.status !== 'all' && {status: filters.status}),
        ...(filters.rating !== 'any' && {rating: filters.rating}),
        ...(['game','vn','avn'].includes(filters.medium) && filters.links && filters.links !== 'all' && {links:filters.links}),
        ...(['game','vn','avn'].includes(filters.medium) && filters.source !== 'all' && {source:filters.source}),
      }})
    },
    toggleGenre(genre) {
      this.genres = this.genres.includes(genre) ? this.genres.filter(item => item !== genre) : [...this.genres, genre]
    },
  },
}
</script>
<style scoped>
.no-content,
.loading {
  display: grid;
  place-items: center;
  margin-top: 2rem;
}

.filters {min-width:0}
.filters summary {cursor:pointer;padding:.65rem;border:1px solid var(--clr-border);border-radius:var(--radius-sm);font-size:var(--txt-small)}
.filters[open] {order:5;flex-basis:100%}
.filters[open] div {display:flex;align-items:end;gap:1rem;flex-wrap:wrap;padding-block:.65rem}
.list-tools .known {display:flex;align-items:center}
.list-tools {display:flex; align-items:end; flex-wrap:wrap; gap:.9rem; padding-block:1rem}
.list-tools label {display:grid; gap:.35rem; font-size:var(--txt-small); min-width:0}
.find {flex:1 1 15rem}
.list-tools input,.list-tools select {font:inherit; color:var(--clr-text); background:var(--clr-bg);border:1px solid var(--clr-border);border-radius:var(--radius-sm);padding:.65rem;min-width:0}
.total {margin-bottom:.75rem}
.loaded {
  grid-template-columns: minmax(0, 1fr);
  display: grid;
  place-items: center;
}
.loaded > * {
  min-width:0;
  width: min(100%, 70rem);
}
</style>
