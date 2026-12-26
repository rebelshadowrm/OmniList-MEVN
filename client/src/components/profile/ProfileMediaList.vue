<template>
  <div v-if="loading" class="loading" role="status">
    <h2>Loading...</h2>
  </div>
  <div v-else-if="failed" class="no-content" role="status">
    <h2>Profile list unavailable.</h2>
  </div>
  <div v-else class="loaded">
    <label>Search this list
      <input v-model.trim="query" type="search" placeholder="Title or genre">
    </label>
    <span role="status"> {{ filtered.length }} of {{ rows.length }} entries</span>
    <section v-if="readingRows.length" aria-labelledby="continue-reading">
      <h2 id="continue-reading">Continue Reading</h2>
      <label>Reading list
        <select v-model="readingView">
          <option v-for="[key,label] in readingViews" :key="key" :value="key">{{ label }}</option>
        </select>
      </label>
      <span role="status"> {{ Math.min(readingLimit, continuations.length) }} of {{ continuations.length }} shown</span>
      <p v-if="['fifty','hundred'].includes(readingView)">Includes known series lengths and chapters you have reached.</p>
      <ul class="continue-list">
        <li v-for="row in continuations.slice(0, readingLimit)" :key="row._id">
          <a v-if="row.reading.url" :href="row.reading.url" rel="noreferrer noopener" target="_blank">
            {{ row.title }} · {{ row.reading.chapter ? 'Resume ' + row.reading.chapter : 'Open saved page' }}
          </a>
          <span v-else>{{ row.title }} · Choose a saved page</span>
          <small v-if="row.reading.completedChapter">Completed through {{ row.reading.completedChapter }}</small>
          <router-link v-if="row.workId" :to="'/works/' + row.workId">
            {{ row.reading.review ? 'Review edition' : row.reading.resolution === 'identified' ? 'Saved places and rating' : 'Review saved work' }}
          </router-link>
        </li>
      </ul>
      <button v-if="readingLimit < continuations.length" type="button" @click="readingLimit += 20">Show more saved places</button>
      <button v-if="readingLimit > 6" type="button" @click="readingLimit = 6">Show fewer</button>
    </section>
    <ProfileNav label="List media types" :sections="mediaTabs" :active="medium" :wrap="compact"
                @active="setFilter('medium', $event)"/>
    <ProfileNav label="List status" :sections="statusTabs" :active="status" :wrap="compact"
                @active="setFilter('status', $event)"/>
    <div>
      <label for="profile-list-sort">Sort</label>
      <select id="profile-list-sort" :value="sort" @change="setFilter('sort', $event.target.value)">
        <option value="title">Title A–Z</option>
        <option value="title-desc">Title Z–A</option>
        <option value="progress">Progress high to low</option>
        <option value="progress-asc">Progress low to high</option>
        <option value="rating">Rating high to low</option>
        <option value="rating-asc">Rating low to high</option>
        <option value="type">Type A–Z</option>
        <option value="type-desc">Type Z–A</option>
      </select>
      {{ ' ' }}
      <label for="profile-list-rating">Rating</label>
      <select id="profile-list-rating" :value="rating" @change="setFilter('rating', $event.target.value)">
        <option value="any">Any rating</option>
        <option value="9-plus">9 and up</option>
        <option value="9">Exactly 9</option>
        <option value="10">Exactly 10</option>
      </select>
      <template v-if="ownerId && gameMedium">
        <label for="profile-game-links">Game pages</label>
        <select id="profile-game-links" :value="links" @change="setFilter('links', $event.target.value)">
          <option v-for="[key,label] in linkOptions" :key="key" :value="key">{{ label }} ({{ linkCount(key, source) }})</option>
        </select>
        <details :open="source !== 'all'">
          <summary>Diagnostics</summary>
          <label for="profile-game-source">Verified page sources</label>
          <select id="profile-game-source" :value="source" @change="setFilter('source', $event.target.value)">
            <option v-for="[key,label] in sourceOptions" :key="key" :value="key">{{ label }} ({{ linkCount(links,key) }})</option>
          </select>
        </details>
      </template>
      <GenreFilterSelect v-if="medium !== 'all' && genreOptions.length" :key="medium"
                         label="Tags and genres" placeholder="Search visible tags and genres"
                         :options="genreOptions" :included="genres"
                         @genre-clicked="toggleGenre" @genre-isolated="genres = [$event]" @clear="genres = []"/>
    </div>
    <div v-if="!filtered.length" class="no-content">
      <h2>{{ rows.length ? 'No entries match these filters.' : 'No visible list entries.' }}</h2>
    </div>
    <template v-else>
      <ListComponent :media-list="filtered.slice(0, limit)" :profile-owner-id="ownerId" :compact="compact"
                     profile-list show-status :sort="sort" @sort="sortBy"/>
      <button v-if="limit < filtered.length" type="button" @click="limit += 100">
        Show more ({{ limit }} of {{ filtered.length }})
      </button>
    </template>
  </div>
</template>

<script>
import GenreFilterSelect from "../GenreFilterSelect.vue";
import ListComponent from "../ListComponent.vue";
import ProfileNav from "./ProfileNav.vue";
import {readingViews,inReadingView} from '../../utils/pilotFilters'

const tabs = [
  ['all', 'All'], ['anime', 'Anime'], ['manga', 'Manga'], ['book', 'Books'],
  ['game', 'Games'], ['tv', 'TV'], ['movie', 'Movies'], ['vn', 'VN'], ['avn', 'AVN'],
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
const allowedRatings = ['any', '9-plus', '9', '10']
const mangaKinds = new Set(['MANGA', 'MANHWA', 'MANHUA', 'WEBCOMIC'])
const titles = new Intl.Collator(undefined, {sensitivity: 'base', numeric: true})

function matchesMedium(row, medium) {
  if (medium === 'all') return true
  if (medium === 'manga') return mangaKinds.has(row.mediaType)
  if (medium === 'vn' || medium === 'avn') return row.classifications?.includes(medium.toUpperCase())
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
    rows: {type: Array, required: true},
    ownerId: String,
    loading: Boolean,
    failed: Boolean,
    compact: Boolean,
  },
  data: () => ({query:'', readingLimit:6, genres: [], readingViews, readingView:'all', limit:100, linkOptions, sourceOptions}),
  computed: {
    readingRows() {
      if (!this.ownerId) return []
      return this.filtered.filter(row => {
        if (!row.reading) return false
        if (!row.reading.url) return true
        try {
          const url = new URL(row.reading.url)
          return url.protocol === 'https:' && !url.username && !url.password
        } catch { return false }
      })
    },
    continuations() {
      return this.readingRows.filter(row => inReadingView(row,this.readingView))
        .sort((a, b) => a.reading.order - b.reading.order)
    },
    medium() {
      const value = this.$route.query.medium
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
      return allowedSorts.includes(value) ? value : 'title'
    },
    rating() {
      const value = this.$route.query.rating
      return allowedRatings.includes(value) ? value : 'any'
    },
    mediaTabs() {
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
      return this.medium === 'all' ? [] : [...new Set(this.scopedRows.flatMap(row => row.genres ?? []))]
    },
    matching() {
      return this.filteredByRating.filter(row => matchesLinks(row, this.links) && matchesLinks(row,this.source))
    },
    filteredByRating() {
      const tags = this.genres.filter(tag => this.genreOptions.includes(tag))
      return this.scopedRows.filter(row => {
        const score = Number(row.rating)
        const ratingMatches = this.rating === 'any' || (this.rating === '9-plus' ? score >= 9 && score <= 10 : score === Number(this.rating))
        return ratingMatches && tags.every(tag => row.genres?.includes(tag))
      })
    },
    statusTabs() {
      const ids = new Set(this.matching.map(row => groupId(row.status)))
      return [['all', 'All statuses'], ...[...statusGroups, ['other', 'Other']]
        .filter(([id]) => ids.has(id) || id === this.status).map(([id, label]) => [id, label])]
    },
    status() {
      const id = this.$route.query.status
      if (id === 'other') return id
      return statusGroups.find(([, , statuses]) => statuses.includes(id))?.[0] ?? 'all'
    },
    filtered() {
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
        return titles.compare(a.title, b.title) * (this.sort === 'title-desc' ? -1 : 1)
      })
    },
  },
  watch: {
    query() { this.limit = 100 },
    continuations() { this.readingLimit = 6 },
    sort() { this.limit = 100 },
    status() { this.limit = 100 },
    rating() { this.limit = 100 },
    links() { this.limit = 100 },
    source() { this.limit = 100 },
    genres() { this.limit = 100 },
    medium() { this.genres = [] },
    rows() { this.genres = [] },
  },
  methods: {
    linkCount(links,source) {
      return this.filteredByRating.filter(row => (this.status === 'all' || groupId(row.status) === this.status)
        && matchesLinks(row,links) && matchesLinks(row,source)).length
    },
    sortBy(key) {
      this.setFilter('sort', this.sort === key ? alternateSort[key] : key)
    },
    setFilter(key, value) {
      const filters = {medium: this.medium, sort: this.sort, rating: this.rating, status: this.status, links:this.links, source:this.source, [key]: value}
      if (key === 'medium') filters.status = 'all'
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

.continue-list {
  list-style: none;
  padding: 0;
  margin-block: .5rem 1.25rem;
  max-height: 18rem;
  overflow-y: auto;
}
.continue-list li {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: .25rem 1rem;
  overflow-wrap: anywhere;
  border-bottom: 1px solid var(--clr-secondary-200-1);
}
.continue-list a {
  padding-block: .65rem;
  overflow-wrap: anywhere;
  text-decoration: underline;
}
.loaded {
  grid-template-columns: minmax(0, 1fr);
  display: grid;
  place-items: center;
}
.loaded > * {
  width: min(100%, 70rem);
}
</style>
