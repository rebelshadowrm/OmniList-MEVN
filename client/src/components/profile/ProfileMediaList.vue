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
    <div>
      <label for="profile-list-sort">Sort</label>
      <select id="profile-list-sort" :value="sort" @change="setFilter('sort', $event.target.value)">
        <option value="status">Group by status</option>
        <option value="rating">Rating high to low</option>
        <option value="rating-asc">Rating low to high</option>
        <option value="title">Title A–Z</option>
      </select>
      {{ ' ' }}
      <label for="profile-list-rating">Rating</label>
      <select id="profile-list-rating" :value="rating" @change="setFilter('rating', $event.target.value)">
        <option value="any">Any rating</option>
        <option value="9-plus">9 and up</option>
        <option value="9">Exactly 9</option>
        <option value="10">Exactly 10</option>
      </select>
      <p v-if="sort === 'status' && groups.length">
        <label for="profile-status-jump">Jump to status</label>
        <select id="profile-status-jump" value="" @change="jumpTo($event)">
          <option value="">Choose a status</option>
          <option v-for="group in groups" :key="group.id" :value="group.id">{{ group.label }}</option>
        </select>
      </p>
      <GenreFilterSelect v-if="medium !== 'all' && genreOptions.length" :key="medium"
                         label="Tags and genres" placeholder="Search visible tags and genres"
                         :options="genreOptions" :included="genres"
                         @genre-clicked="toggleGenre" @genre-isolated="genres = [$event]" @clear="genres = []"/>
    </div>
    <div v-if="!filtered.length" class="no-content">
      <h2>{{ rows.length ? 'No entries match these filters.' : 'No visible list entries.' }}</h2>
    </div>
    <template v-else-if="sort === 'status'">
      <div v-for="group in groups" :key="group.id" :class="group.id">
        <h3 :id="'profile-list-' + group.id" tabindex="-1">{{ group.label }}</h3>
        <ListComponent :media-list="group.rows" :profile-owner-id="ownerId" :compact="compact" profile-list/>
      </div>
    </template>
    <ListComponent v-else :media-list="filtered" :profile-owner-id="ownerId" :compact="compact" profile-list show-status/>
  </div>
</template>

<script>
import GenreFilterSelect from "../GenreFilterSelect.vue";
import ListComponent from "../ListComponent.vue";
import ProfileNav from "./ProfileNav.vue";

const tabs = [
  ['all', 'All'], ['anime', 'Anime'], ['manga', 'Manga'], ['book', 'Books'],
  ['game', 'Games'], ['tv', 'TV'], ['movie', 'Movies'], ['vn', 'VN'], ['avn', 'AVN'],
]
const statusGroups = [
  ['planning', 'Planning', ['planning']],
  ['watching', 'In Progress', ['watching', 'reading', 'playing', 'repeating']],
  ['caught-up', 'Caught up', ['caught-up']],
  ['completed', 'Completed', ['completed']],
  ['on-hold', 'On Hold', ['on-hold']],
  ['dropped', 'Dropped', ['dropped']],
]
const allowedSorts = ['status', 'rating', 'rating-asc', 'title']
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
  data: () => ({genres: []}),
  computed: {
    medium() {
      const value = this.$route.query.medium
      return tabs.some(([id]) => id === value) ? value : 'all'
    },
    sort() {
      const value = this.$route.query.sort
      return allowedSorts.includes(value) ? value : 'status'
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
      return this.rows.filter(row => matchesMedium(row, this.medium))
    },
    genreOptions() {
      return this.medium === 'all' ? [] : [...new Set(this.scopedRows.flatMap(row => row.genres ?? []))]
    },
    filtered() {
      const tags = this.genres.filter(tag => this.genreOptions.includes(tag))
      return this.scopedRows.filter(row => {
        const score = Number(row.rating)
        const ratingMatches = this.rating === 'any' || (this.rating === '9-plus' ? score >= 9 && score <= 10 : score === Number(this.rating))
        return ratingMatches && tags.every(tag => row.genres?.includes(tag))
      }).sort((a, b) => {
        if (this.sort.startsWith('rating')) {
          const rating = Number(b.rating ?? -1) - Number(a.rating ?? -1)
          if (rating) return this.sort === 'rating' ? rating : -rating
        }
        return titles.compare(a.title, b.title)
      })
    },
    groups() {
      const grouped = new Map()
      for (const row of this.filtered) {
        const id = groupId(row.status)
        if (!grouped.has(id)) grouped.set(id, [])
        grouped.get(id).push(row)
      }
      return [...statusGroups, ['other', 'Other']].filter(([id]) => grouped.has(id))
        .map(([id, label]) => ({id, label, rows: grouped.get(id)}))
    },
  },
  watch: {
    medium() { this.genres = [] },
    rows() { this.genres = [] },
  },
  methods: {
    setFilter(key, value) {
      const filters = {medium: this.medium, sort: this.sort, rating: this.rating, [key]: value}
      this.$router.replace({query: {
        section: 'list',
        ...(filters.medium !== 'all' && {medium: filters.medium}),
        ...(filters.sort !== 'status' && {sort: filters.sort}),
        ...(filters.rating !== 'any' && {rating: filters.rating}),
      }})
    },
    toggleGenre(genre) {
      this.genres = this.genres.includes(genre) ? this.genres.filter(item => item !== genre) : [...this.genres, genre]
    },
    jumpTo(event) {
      const target = document.getElementById('profile-list-' + event.target.value)
      if (target) {
        target.focus({preventScroll: true})
        target.scrollIntoView({block: 'start'})
      }
      event.target.value = ''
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

.loaded {
  display: grid;
  place-items: center;
}
.loaded > * {
  width: min(100%, 70rem);
}

h3 {
  display: block;
  width: 100%;
  max-width: min(100%, 70rem);
  padding: 1rem 0;
  background-color: var(--clr-secondary-200-1);
  text-align: center;
  font-size: var(--txt-med);
}
</style>\n
