<template>
  <section>
    <MediaBrowseControls
        :search="search ?? ''"
        :filter-year="filterYear"
        :year-label="media.yearFilterLabel"
        :sort-types="sortTypes"
        :sort-value="selectedSortValue"
        :supports-genre-filters="supportsGenreFilters()"
        :supports-year-filter="supportsYearFilter()"
        :genres="genres"
        :included-genres="activeGenres() ?? []"
        :excluded-genres="activeExcludedGenres() ?? []"
        :is-refreshing="isRefreshing"
        @search-change="search = $event"
        @year-change="filterYear = $event"
        @sort-change="updateSortValue"
        @apply-filters="applyFilters"
        @cycle-genre="cycleGenre"
        @isolate-genre="isolateGenre"
        @clear-genre-filters="clearGenreFilters"
    />
    <p v-if="listError" role="alert">{{ listError }}</p>
    <div v-if="loading" class="loading">
      <h1>Loading...</h1>
    </div>
    <div v-else-if="errorMessage" class="browse-message error-message">
      <h1>{{errorMessage}}</h1>
    </div>
    <div v-else-if="data.length === 0" class="browse-message">
      <h1>No results found.</h1>
    </div>
    <BrowseGrid v-else :items="data" :more="!ended && !pageError" v-slot="{items}">
      <BrowseItem v-for="item in items" :key="item.id"
                  :description="item.description"
                  :id="item.id"
                  :work-id="item.workId"
                  :entity-ref="item.entityRef"
                  :img="item.coverImage.large"
                  :score="item.averageScore"
                  :title="item.title?.english ?? item.title?.romaji"
                  :progress-value="mediaProgressValue(item)"
                  :progress-total="item.progressTotal ?? item?.[media.totalField]"
                  :progress-label="media.progressLabel"
                  :media-path="media.path"
                  :genres="item.genres"
                  :is-logged-in="isLoggedIn()"
                  :is-adding="libraryPending || isAdding(item)"
                  :list-item="listItemFor(item)"
                  :active-status="media.activeStatus"
                  :active-status-label="media.activeStatusLabel"
                  :selected-genres="activeGenres() ?? []"
                  :excluded-genres="activeExcludedGenres() ?? []"
                  @genre-clicked="cycleGenre"
                  @genre-isolated="isolateGenre"
                  @quick-add="quickAddToList(item, $event)"
                  @list-entry-change="updateListEntry(item, $event)"
                  @remove-from-list="removeFromList(item)"
      />
    </BrowseGrid>
    <template v-if="data.length && !loading && !isRefreshing && !errorMessage && !ended">
      <p v-if="pageError" role="alert">Could not load more titles.</p>
      <BrowseMore :busy="paging" :retry="pageError" @load="nextPage" />
    </template>
  </section>
</template>

<script>
import {axiosAuth} from "../../axiosInterceptor"
import BrowseMore from "./BrowseMore.vue"
import BrowseGrid from "./BrowseGrid.vue"
import BrowseItem from "../BrowseItem.vue"
import MediaBrowseControls from "./MediaBrowseControls.vue"
import CatalogService from "../../services/CatalogService"
import MediaListService from "../../services/MediaListService"
import useUser from "../../composables/user"
import {useLibraryStore} from "../../stores/libraryStore"
import {mediaConfig, mediaSortOptions} from "../../config/mediaTypes.js"
import {buildLibraryEntryPayload, libraryEntryKey, mediaExternalId} from "../../utils/libraryPayload"

export default {
  name: "MediaBrowseView",
  components: {
    BrowseItem, BrowseMore, BrowseGrid,
    MediaBrowseControls,
  },
  props: {
    mediaType: {
      type: String,
      default: 'ANIME',
    },
  },
  data() {
    return {
      data: [], pageKey:null, page:1, paging:false, ended:false, pageError:false, pageRun:0,
      genres: [],
      search: undefined,
      filterYear: undefined,
      genre: undefined,
      excludedGenre: undefined,
      sortBy: null,
      loading: true,
      libraryPending: false,
      listError:'',
      loadId: 0,
      errorMessage: '',
      isRefreshing: false,
      refreshId: 0,
      fetchRequestId: 0,
      skipNextRouteFetch: false,
      resultCache: new Map(),
      addingKeys: {},
    }
  },
  beforeUnmount(){this.loadId++;this.pageRun++;this.fetchRequestId++},
  async created() {
    this.loading = true
    await this.startBrowse(true)
  },
  computed: {
    owner(){return this.currentUser()?._id},
    media() {
      return mediaConfig(this.mediaType)
    },
    sortTypes() {
      return this.sortTypesForSearch()
    },
    selectedSortValue: {
      get() {
        return this.activeSort()
      },
      set(value) {
        this.sortBy = this.sortTypes.find(type => type.value === value) ?? this.sortTypes[0]
      },
    },
  },
  watch: {
    owner(){this.startBrowse(true)},
    async mediaType() {
      this.data = []
      this.errorMessage = ''
      this.loading = true
      await this.startBrowse(false)
    },
    async '$route.query'() {
      if (this.skipNextRouteFetch) {
        this.skipNextRouteFetch = false
        return
      }

      this.hydrateFiltersFromRoute()
      await this.fetchData({quiet: !this.loading})
    },
  },
  methods: {
    libraryStore() {
      return useLibraryStore()
    },
    currentUser() {
      const {getUser} = useUser()

      return getUser().value?.user
    },
    isLoggedIn() {
      const {getIsLoggedIn} = useUser()

      return getIsLoggedIn().value
    },
    itemKey(item) {
      return libraryEntryKey(item, this.media.type)
    },
    listItemFor(item) {
      const store = this.libraryStore()
      const key = this.itemKey(item)

      return (item.workId && store.itemsByKey['work:'+item.workId]) || (key && store.itemsByKey[key]) || null
    },
    isAdding(item) {
      const key = this.itemKey(item)

      return key ? !!this.addingKeys[key] : false
    },
    setAdding(item, value) {
      const key = this.itemKey(item)
      if (!key) {
        return
      }

      this.addingKeys = {
        ...this.addingKeys,
        [key]: value,
      }
    },
    setLibraryItem(item) {
      const key = libraryEntryKey(item, item?.mediaType ?? this.media.type)
      if (item.catalogEntityId) this.libraryStore().setItem('work:'+item.catalogEntityId,item)
      if (key && (item.entityRef?.key || !item.source || item.source===this.media.source)) this.libraryStore().setItem(key,item)
    },
    async startBrowse(useCache) {
      this.listError=''
      this.libraryStore().clear()
      const id = ++this.loadId
      this.fetchRequestId++
      this.libraryPending = true
      // List badges can arrive after the catalog. Prevent adding twice while they load.
      void this.loadLibraryItems(id).finally(() => {
        if (id === this.loadId) this.libraryPending = false
      })
      const genres = this.loadGenreOptions(id)
      if (this.$route.query.genre || this.$route.query.exclude) await genres
      if (id !== this.loadId) return
      this.hydrateFiltersFromRoute()
      await this.fetchData({useCache})
    },
    async loadLibraryItems(id) {
      if (!this.isLoggedIn()) {
        return
      }

      const user = this.currentUser()
      if (!user?._id) {
        return
      }

      try {
        const list = await MediaListService.mediaCardStates(user._id, this.media.type)
        if (id === this.loadId && this.currentUser()?._id === user._id) list.forEach(item => this.setLibraryItem(item))
      } catch {
        if(id===this.loadId)this.listError='Unable to load your list. Reload before making changes.'
      }
    },
    updateSortValue(value) {
      this.selectedSortValue = value
    },
    sortTypesForSearch(search = this.activeSearch()) {
      return mediaSortOptions(this.mediaType, {search})
    },
    defaultSortValue() {
      return this.media.defaultSort ?? this.sortTypes[0]?.value
    },
    supportsGenreFilters() {
      return this.genres.length > 0
    },
    supportsYearFilter() {
      return !!this.media.yearFilterLabel
    },
    async loadGenreOptions(id) {
      try {
        const data = await CatalogService.genres(this.media.catalogPath)
        if (id === this.loadId) this.genres = data.map(genre => genre.name)
      } catch (err) {
        console.log(err.message)
        if (id === this.loadId) this.genres = [...(this.media.genreOptions ?? [])]
      }
    },
    queryValue(value) {
      return Array.isArray(value) ? value[0] : value
    },
    queryGenres(value) {
      if (!this.supportsGenreFilters()) {
        return []
      }

      const values = Array.isArray(value) ? value : value ? [value] : []

      return values
          .flatMap(item => `${item}`.split(','))
          .map(item => item.trim())
          .filter(item => this.genres.includes(item))
    },
    querySort(value, search = this.activeSearch()) {
      const sort = this.queryValue(value)
      const sortTypes = this.sortTypesForSearch(search)

      return sortTypes.find(type => type.value === sort) ?? sortTypes.find(type => type.value === this.defaultSortValue()) ?? sortTypes[0]
    },
    queryYear(value) {
      if (!this.supportsYearFilter()) {
        return null
      }

      const year = Number(this.queryValue(value))

      return Number.isInteger(year) && year >= 1900 && year <= 2100 ? year : null
    },
    normalizedQuery(query = this.$route.query) {
      const search = (this.queryValue(query.search) ?? this.queryValue(query.q))?.trim() || null
      const genres = this.queryGenres(query.genre)
      const excludedGenres = this.queryGenres(query.exclude)
      const sort = this.querySort(query.sort, search).value
      const year = this.queryYear(query.year)

      return {
        search,
        genres: genres.length ? [...genres].sort() : null,
        excludedGenres: excludedGenres.length ? [...excludedGenres].sort() : null,
        sort,
        year,
      }
    },
    hydrateFiltersFromRoute() {
      const query = this.normalizedQuery()

      this.search = query.search ?? undefined
      this.filterYear = query.year ?? undefined
      this.genre = query.genres ? [...query.genres] : undefined
      this.excludedGenre = query.excludedGenres ? [...query.excludedGenres] : undefined
      this.sortBy = this.querySort(query.sort, query.search)
      this.normalizeSearchAwareSort()
    },
    queryFromFilters() {
      const query = {}
      const search = this.activeSearch()
      const year = this.activeYear()
      const genres = this.activeGenres()
      const excludedGenres = this.activeExcludedGenres()
      const sort = this.activeSort()

      if (search) {
        query.search = search
      }

      if (genres && this.supportsGenreFilters()) {
        query.genre = genres
      }

      if (excludedGenres && this.supportsGenreFilters()) {
        query.exclude = excludedGenres
      }

      if (year && this.supportsYearFilter()) {
        query.year = year
      }

      if (sort !== this.defaultSortValue()) {
        query.sort = sort
      }

      return query
    },
    queriesMatch(queryA, queryB) {
      return JSON.stringify(this.normalizedQuery(queryA)) === JSON.stringify(this.normalizedQuery(queryB))
    },
    async syncRoute({replace = false} = {}) {
      const query = this.queryFromFilters()

      if (this.queriesMatch(this.$route.query, query)) {
        return false
      }

      this.skipNextRouteFetch = true

      try {
        await this.$router[replace ? 'replace' : 'push']({
          name: this.media.browseRoute,
          query,
        })
        return true
      } catch (err) {
        this.skipNextRouteFetch = false
        throw err
      }
    },
    activeSearch() {
      return this.search?.trim()?.length > 0 ? this.search.trim() : null
    },
    normalizeSearchAwareSort() {
      if (this.media.type !== 'BOOK') {
        return
      }

      if (!this.activeSearch() && this.sortBy?.value === 'relevance') {
        this.sortBy = this.sortTypes.find(type => type.value === this.defaultSortValue()) ?? this.sortTypes[0]
        return
      }

      if (this.activeSearch() && !this.sortBy) {
        this.sortBy = this.sortTypes[0]
      }
    },
    activeYear() {
      return this.queryYear(this.filterYear)
    },
    activeGenres() {
      return this.genre?.length > 0 ? this.genre : null
    },
    activeExcludedGenres() {
      return this.excludedGenre?.length > 0 ? this.excludedGenre : null
    },
    hasActiveGenreFilters() {
      return !!(this.activeGenres() || this.activeExcludedGenres())
    },
    addGenre(list, genre) {
      return [...new Set([...(list ?? []), genre])]
    },
    removeGenre(list, genre) {
      const updated = (list ?? []).filter(item => item !== genre)

      return updated.length ? updated : undefined
    },
    activeSort() {
      return this?.sortBy?.value ?? this.defaultSortValue()
    },
    cacheKey({
      search = this.activeSearch(),
      genres = this.activeGenres(),
      excludedGenres = this.activeExcludedGenres(),
      sort = this.activeSort(),
      year = this.activeYear(),
    } = {}) {
      return JSON.stringify({
        search,
        genres: genres ? [...genres].sort() : null,
        excludedGenres: excludedGenres ? [...excludedGenres].sort() : null,
        sort,
        year,
        mediaType: this.media.type,
      })
    },
    cacheResults(key, media) {
      this.resultCache.set(key, media)
    },
    mergeResults(priorityResults, fetchedResults) {
      const seen = new Set(priorityResults.map(item => item.id))

      return [
        ...priorityResults,
        ...fetchedResults.filter(item => !seen.has(item.id)),
      ]
    },
    localFilterMatches() {
      const sort = this.activeSort()
      const year = this.activeYear()
      const sourceKeys = [
        this.cacheKey({search: this.activeSearch(), genres: null, excludedGenres: null, sort, year}),
        this.cacheKey({search: null, genres: null, excludedGenres: null, sort, year}),
      ]
      const sourceResults = [
        ...this.data,
        ...sourceKeys.flatMap(key => this.resultCache.get(key) ?? []),
      ]
      const seen = new Set()
      const includedGenres = this.activeGenres() ?? []
      const excludedGenres = this.activeExcludedGenres() ?? []

      return sourceResults.filter(item => {
        if (seen.has(item.id)) {
          return false
        }

        if (includedGenres.length && !includedGenres.every(genre => item.genres?.includes(genre))) {
          return false
        }

        if (excludedGenres.some(genre => item.genres?.includes(genre))) {
          return false
        }

        seen.add(item.id)
        return true
      })
    },
    mediaProgressValue(item) {
      return item?.progressDisplay ?? this.aniListProgressDisplay(item) ?? item?.[this.media.totalField]
    },
    formatAiringDate(airingAt) {
      if (!airingAt) {
        return null
      }

      return new Date(airingAt * 1000).toLocaleDateString('en-US', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      })
    },
    aniListProgressDisplay(item) {
      if (this.media.type !== 'ANIME' || !item?.nextAiringEpisode?.episode) {
        return null
      }

      const episode = item.nextAiringEpisode.episode
      const total = item.episodes && item.episodes >= episode ? `/${item.episodes}` : ''
      const airDate = this.formatAiringDate(item.nextAiringEpisode.airingAt)
      const airDateLabel = airDate ? ` airing ${airDate}` : ''

      return `${episode}${total}${airDateLabel}`
    },
    resetPages(){
      this.pageRun++
      this.pageKey=this.cacheKey()
      this.page=1
      this.paging=false
      this.ended=false
      this.pageError=false
    },
    async nextPage(){
      if(this.paging || this.ended || this.isRefreshing || this.loading)return
      const run=this.pageRun, key=this.pageKey
      if(key!==this.cacheKey())return
      this.paging=true
      this.pageError=false
      try{
        const rows=await this.requestMedia({page:this.page+1})
        if(run!==this.pageRun || key!==this.cacheKey())return
        const next=this.mergeResults(this.data,rows)
        this.ended=next.length===this.data.length
        this.data=next
        this.page++
      }catch{
        if(run===this.pageRun)this.pageError=true
      }finally{if(run===this.pageRun)this.paging=false}
    },
    async requestMedia({
      page=1,
      search = this.activeSearch(),
      genres = this.activeGenres(),
      excludedGenres = this.activeExcludedGenres(),
      sort = this.activeSort(),
      year = this.activeYear(),
    } = {}) {
      this.errorMessage = ''

      try {
        const params = {page,search, genre:genres, exclude:excludedGenres, sort, year, cards:1}
        const domain = this.media.catalogPath
        // Trending and new releases include titles nobody has saved yet.
        if (!search) {
          try {
            const latest = await CatalogService.search(domain, {...params, discovery:1})
            if (latest.length) return latest
          } catch { /* The shared catalog remains available during connector outages. */ }
        }
        return await CatalogService.search(domain, params)
      } catch(err) {
        if(page>1)throw err
        console.log(err.message)
        this.errorMessage = err.message
        return []
      }
    },
    // A native or alternate-source page has no AniList ID. Use its OmniList
    // binding and revision, just as the detail page does.
    async addSavedWork(item, values, owner) {
      const path='/api/work-tracking/'+item.workId
      const {data}=await axiosAuth.get(path,{params:{summary:1}})
      if(data.ownerId!==owner || this.currentUser()?._id!==owner)return
      const binding=data.binding ?? (await axiosAuth.put(path,{
        baseRevision:0,patch:{status:values.status ?? this.media.activeStatus,progress:values.progress ?? 0},
      },{headers:{'X-OmniList-Owner':owner}})).data.binding
      if(this.currentUser()?._id===owner)this.libraryStore().setItem(this.itemKey(item),
        {...binding.tracking,_id:binding.trackingId,workId:item.workId,catalogEntityId:item.workId,entityRef:item.entityRef})
    },
    async quickAddToList(item, values = {}) {
      const user = this.currentUser()
      if (!user?._id) {
        return
      }

      this.listError=''
      this.setAdding(item, true)
      try {
        if(item.workId && item.workId===item.id)return await this.addSavedWork(item, values, user._id)
        const payload = {
          ...buildLibraryEntryPayload({
            userId: user._id,
            mediaType: this.media.type,
            catalogItem: item,
          }),
          status: values.status ?? this.media.activeStatus,
          progress: values.progress ?? 0,
        }
        const res = await MediaListService.createMediaListItem(payload)
        if (this.owner===user._id && [200, 201].includes(res?.status) && res.data) {
          this.setLibraryItem(res.data)
        } else if(this.owner===user._id)this.listError='Unable to add this title. Try again.'
      } catch {
        if(this.owner===user._id)this.listError='Unable to add this title. Try again.'
      } finally {
        this.setAdding(item, false)
      }
    },
    async updateListEntry(item, values = {}) {
      const user = this.currentUser()
      const listItem = this.listItemFor(item)
      const externalId = mediaExternalId(listItem) || mediaExternalId(item)
      if (!user?._id || !listItem || !externalId) {
        return
      }

      const progress = Number(values.progress ?? listItem.progress ?? 0)
      if (!Number.isFinite(progress))return

      const data = {
        status: values.status ?? listItem.status,
        ...(progress>=0 && progress!==listItem.progress && {progress}),
      }

      this.listError=''
      try {
        if(item.workId || listItem.catalogEntityId){
          const workId=item.workId || listItem.catalogEntityId
          const path='/api/work-tracking/'+workId
          const {data:state}=await axiosAuth.get(path,{params:{summary:1}})
          if(this.owner!==user._id || state.ownerId!==user._id || state.binding?.trackingId!==listItem._id)throw new Error('List changed')
          const {data:result}=await axiosAuth.put(path,{baseRevision:state.binding.trackingRevision,patch:data},{headers:{'X-OmniList-Owner':user._id}})
          if(this.owner===user._id)this.setLibraryItem({...listItem,...result.binding.tracking,catalogEntityId:workId})
          return
        }
        const res = await MediaListService.updateMediaListItem(user._id, this.media.type, externalId, data)
        if (this.owner===user._id && res?.status === 200) {
          this.setLibraryItem({...listItem, ...data})
        } else if(this.owner===user._id)this.listError='Unable to save this change. Try again.'
      } catch {
        if(this.owner===user._id)this.listError='Unable to save. Check your latest entry and try again.'
      }
    },
    async removeFromList(item) {
      const listItem = this.listItemFor(item)
      if (!listItem?._id) {
        return
      }

      const owner=this.owner
      this.listError=''
      try {
        const work=item.workId || listItem.catalogEntityId
        let res
        if(work){
          const path='/api/work-tracking/'+work
          const {data}=await axiosAuth.get(path,{params:{summary:1}})
          if(data.ownerId!==owner || data.binding?.trackingId!==listItem._id || this.owner!==owner)throw new Error('List changed')
          res=await axiosAuth.delete(path,{data:{baseRevision:data.binding.trackingRevision},headers:{'X-OmniList-Owner':owner}})
        }else res=await MediaListService.deleteMediaListItem(listItem._id)
        if (res?.status === 204 && owner===this.owner) {
          if(work)this.libraryStore().removeItem('work:'+work)
          const storedKey=libraryEntryKey(listItem,this.media.type)
          if(storedKey)this.libraryStore().removeItem(storedKey)
          const key = this.itemKey(item)
          if (key) {
            this.libraryStore().removeItem(key)
          }
        } else if(owner===this.owner)this.listError='Unable to remove this entry. Try again.'
      } catch {
        if(owner===this.owner)this.listError='Unable to remove this entry. Check your latest entry and try again.'
      }
    },
    async fetchData({useCache = true, quiet = false} = {}) {
      this.resetPages()
      const fetchRequestId = this.fetchRequestId + 1
      this.fetchRequestId = fetchRequestId
      const key = this.cacheKey()
      const cachedResults = this.resultCache.get(key)

      if (useCache && cachedResults) {
        this.errorMessage = ''
        this.data = cachedResults

        if (quiet) {
          this.refreshResults(key)
        }

        return cachedResults
      }

      if (quiet) {
        this.refreshId += 1
        this.isRefreshing = true
      } else {
        this.loading = true
      }

      try {
        const media = await this.requestMedia()
        if (fetchRequestId !== this.fetchRequestId) {
          return media
        }

        this.cacheResults(key, media)
        this.data = media
        return media
      } finally {
        if (fetchRequestId === this.fetchRequestId) {
          this.loading = false
          this.isRefreshing = false
        }
      }
    },
    async refreshResults(key = this.cacheKey(), priorityResults = []) {
      this.resetPages()
      const refreshId = this.refreshId + 1
      const mediaType = this.media.type
      this.refreshId = refreshId
      this.isRefreshing = true

      try {
        const media = await this.requestMedia()

        if (refreshId !== this.refreshId || mediaType !== this.media.type) {
          return media
        }

        this.cacheResults(key, media)
        this.data = priorityResults.length ? this.mergeResults(priorityResults, media) : media
        return media
      } finally {
        if (refreshId === this.refreshId) {
          this.isRefreshing = false
        }
      }
    },
    async applyFilters() {
      this.normalizeSearchAwareSort()
      const routeChanged = await this.syncRoute()
      if (routeChanged) {
        await this.fetchData({quiet: true})
      }
    },
    async applyGenreFilters() {
      const key = this.cacheKey()
      const cachedResults = this.resultCache.get(key)

      if (cachedResults) {
        this.data = cachedResults
        await this.syncRoute()
        this.refreshResults(key, cachedResults)
        return
      }

      if (this.hasActiveGenreFilters()) {
        const localMatches = this.localFilterMatches()
        this.data = localMatches
        await this.syncRoute()
        this.refreshResults(key, localMatches)
        return
      }

      await this.syncRoute()
      await this.fetchData({quiet: true})
    },
    async cycleGenre(genre) {
      const included = this.activeGenres() ?? []
      const excluded = this.activeExcludedGenres() ?? []

      if (!included.includes(genre) && !excluded.includes(genre)) {
        this.genre = this.addGenre(included, genre)
        this.excludedGenre = this.removeGenre(excluded, genre)
      } else if (included.includes(genre)) {
        this.genre = this.removeGenre(included, genre)
        this.excludedGenre = this.addGenre(excluded, genre)
      } else {
        this.excludedGenre = this.removeGenre(excluded, genre)
      }

      await this.applyGenreFilters()
    },
    async isolateGenre(genre) {
      this.genre = [genre]
      this.excludedGenre = undefined
      await this.applyGenreFilters()
    },
    async clearGenreFilters() {
      this.genre = undefined
      this.excludedGenre = undefined
      await this.applyGenreFilters()
    },
  },
}
</script>

<style scoped>
h1 {
  text-align: center;
  margin-top: 2rem;
}

.browse-message {
  display: grid;
  place-items: center;
  min-height: 12rem;
  padding: 2rem;
  text-align: center;
}

.browse-message h1 {
  max-width: 65ch;
}

.error-message h1 {
  color: var(--clr-accent-400);
}
</style>
