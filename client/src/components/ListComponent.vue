<template>
  <OmniTable :class="{compact}" :data="rows"
          sortIconPosition="before">
    <template #head>
      <tr>
        <th class="table-img-head" aria-label="Cover"></th>
        <template v-if="profileList">
          <th v-for="[key,label] in headers" :key="key" :class="'table-' + key + '-head'"
              scope="col" :aria-sort="sortDirection(key)">
            <button class="sort-column" type="button" @click="$emit('sort', key)">
              {{ label }} <span aria-hidden="true">{{ sortDirection(key) === 'ascending' ? '↑' : sortDirection(key) === 'descending' ? '↓' : '↕' }}</span>
            </button>
          </th>
        </template>
        <template v-else>
          <OmniTh class="table-title-head" sortKey="title" defaultSort="desc">Title</OmniTh>
          <OmniTh v-if="!compact" class="table-type-head" sortKey="mediaType">Type</OmniTh>
          <OmniTh class="table-rating-head" sortKey="rating">Rating</OmniTh>
          <OmniTh v-if="!compact" class="table-progress-head" sortKey="progress">Progress</OmniTh>
        </template>
      </tr>
    </template>
    <template #body="{ rows }">
      <tr v-for="row in rows" :key="row._id ?? row.id">
        <td class="table-img-row">
          <router-link v-if="mediaDetailPath(row)" :to="mediaDetailPath(row)">
            <img loading="lazy" :src="imageSrc(row.image, 'poster', row.title)"
                 :alt="row.title"
                 @error="setFallbackImage($event, 'poster', row.title)">
          </router-link>
          <img v-else loading="lazy" :src="imageSrc(row.image, 'poster', row.title)" alt=""
               @error="setFallbackImage($event, 'poster', row.title)">
        </td>
        <td class="table-title-row">
          <component :is="mediaDetailPath(row) ? 'RouterLink' : 'span'" :to="mediaDetailPath(row)"><template
              v-for="(part, index) in titleParts(row.title)" :key="index"><wbr v-if="index">{{ part }}</template></component>
          <div v-if="compact || showStatus">
            <small>{{ rowSummary(row) }}</small>
          </div>
        </td>
        <td v-if="!compact && showType" class="table-type-row">
          {{ mediaLabel(row) }}
        </td>
        <td class="table-rating-row">
          <input type="number" min="0" max="10" step="0.1" inputmode="decimal" placeholder="—"
                 @change="updateRating(row, $event)" @keydown.enter.prevent="$event.target.blur()"
                 :disabled="!canEdit(row) || saving.has(row)"
                 :aria-label="'Rating for ' + row.title" name="rating" class="rating-dropdown"
                 :value="ratingValue(row) || ''">
        </td>
        <td v-if="!compact" class="table-progress-row">
          <span v-if="row.mediaType === 'GAME'">{{ gameProgress(row) }}</span>
          <template v-else>
          <input @change="progressChange(row, $event)"
                 @keydown.enter.prevent="$event.target.blur()"
                 :disabled="!canEdit(row) || saving.has(row)"
                 :aria-label="'Progress for ' + row.title"
                 class="media-progress"
                 min="0"
                 step="any" inputmode="decimal"
                 type="number"
                 :value="progressValue(row)">
          <span class="slash">&nbsp;/&nbsp;</span>
          <span class="totalEps">{{ progressTotal(row) ?? '-' }}</span>
          <i v-if="canEdit(row)" @click="increase(row)" class="fas fa-plus addIcon"></i>
          </template>
        </td>
      </tr>
    </template>
  </OmniTable>
  <p v-if="error" role="alert">{{ error }}</p>
</template>

<script>
import {axiosAuth} from "../axiosInterceptor"
import useUser from "../composables/user"
import MediaListService from "../services/MediaListService";
import UserService from "../services/UserService";
import {MEDIA_TYPES, mediaConfig} from "../config/mediaTypes.js";
import {aniListPath, mediaPathForId} from "../utils/mediaLinks.js";
import {imageOrFallback, useFallbackImage} from "../utils/fallbackImages";
import OmniTable from "./table/OmniTable.vue";
import OmniTh from "./table/OmniTh.vue";

export default {
  name: "ListComponent",
  components: {
    OmniTable,
    OmniTh,
  },
  emits: ['sort'],
  props: {
    sort: {type: String, default: 'title'},
    mediaList: Array,
    animeList: Array,
    profileList: Boolean,
    profileOwnerId: String,
    compact: Boolean,
    showStatus: Boolean,
    showType: {type:Boolean,default:true},
  },
  computed: {
    headers() {
      return [['title','Title'], ['type','Type'], ['rating','Rating'], ['progress','Progress']]
        .filter(([key]) => key !== 'type' || this.showType)
        .filter(([key]) => !this.compact || key === 'title' || key === 'rating')
    },
    rows() {
      return this.mediaList ?? this.animeList ?? []
    },
  },
  data: () => ({
    user: {},
    saving: new Set(), error: '',
    loggedInUser: {}
  }),
  async created() {
    if (this.profileList) return
    try {
      const {getUser} = useUser()
      this.loggedInUser = getUser()
      const username = this?.$route?.params?.username
      const res = await UserService.getUserByUsername(username)
      if (res.status === 200) {
        this.user = res.data
      }

    } catch (err) {
      console.log(err.message)
    }
  },
  methods: {
    sortDirection(key) {
      if (this.sort.split('-')[0] !== key) return 'none'
      return ['title', 'type', 'progress-asc', 'rating-asc'].includes(this.sort) ? 'ascending' : 'descending'
    },
    canEdit(row) {
      if (this.profileList) return Boolean(this.profileOwnerId && row.editable)
      return Boolean(this.user?._id && this.loggedInUser?.user?._id === this.user._id)
    },
    titleParts(title) {
      return this.profileList ? String(title ?? '').split(/(\S{18})(?=\S)/u).filter(Boolean) : [title]
    },
    gameProgress(row) {
      if(row.status==='caught-up')return 'Up to date'
      if(row.status==='completed')return 'Completed'
      if(row.progress>0)return row.progress+'%'
      return row.status==='playing'?'In progress':'—'
    },
    rowSummary(row) {
      const status = {planning:'Planning', watching:'Watching', reading:'Reading', playing:'Playing',
        repeating:'Repeating', 'caught-up':'Up to date', completed:'Completed', 'on-hold':'On Hold', paused:'On Hold', dropped:'Dropped'}[row.status]
      const progress = row.mediaType === 'GAME' ? null :
        this.progressTotal(row) ? this.progressValue(row) + '/' + this.progressTotal(row) : this.progressValue(row) || null
      return [this.compact && this.mediaLabel(row), this.showStatus && status, this.compact && progress].filter(Boolean).join(' · ')
    },
    imageSrc(src, type, label) {
      return imageOrFallback(src, type, label)
    },
    setFallbackImage(event, type, label) {
      useFallbackImage(event, type, label)
    },
    ratingValue(row) {
      const rating = Number(row?.rating)

      return !Number.isFinite(rating) || rating <= 0 ? 0 : rating
    },
    progressValue(row) {
      const progress = Number(row?.progress)

      return !Number.isFinite(progress) || progress < 0 ? 0 : progress
    },
    async saveField(row, key, value) {
      if (!this.canEdit(row) || this.saving.has(row)) return
      this.error = ''
      this.saving.add(row)
      try {
        const owner = this.profileList ? this.profileOwnerId : this.user?._id
        if (this.profileList && row.workId && ['MANGA','ANIME'].includes(row.mediaType)) {
          const url = '/api/work-tracking/' + row.workId
          const {data} = await axiosAuth.get(url, {params:{summary:1}})
          if (data.ownerId !== owner || data.binding?.trackingId !== row._id) throw new Error('List changed')
          const patch = {[key]:key === 'rating' && !value ? null : value}
          await axiosAuth.put(url, {baseRevision:data.binding.trackingRevision, patch})
        } else {
          const clearRating = this.mediaType(row) === 'GAME' && key === 'rating' && !value
          const result = await MediaListService.updateMediaListItem(owner,this.mediaType(row),this.mediaId(row),{[key]:clearRating ? null : value})
          if (result?.status !== 200) throw new Error('Update failed')
        }
        row[key] = value
      } catch {
        this.error = 'Could not save ' + key + ' for ' + row.title + '. Refresh the list and try again.'
      } finally {
        this.saving.delete(row)
      }
    },
    async updateRating(row, e) {
      const input=e.target
      if (input.checkValidity()) await this.saveField(row,'rating',Number(input.value) || 0)
      input.value=String(this.ratingValue(row) || '')
    },
    async increase(row) {
      const next = this.progressValue(row) + 1
      if (this.progressTotal(row) && next > this.progressTotal(row)) return
      await this.saveField(row,'progress',next)
    },
    async progressChange(row, e) {
      const value = Math.max(0,Number(e.target.value) || 0)
      await this.saveField(row,'progress',Math.min(value,this.progressTotal(row) ?? value))
      e.target.value = String(this.progressValue(row))
    },
    mediaType(row) {
      return row?.entityRef?.domain ?? row?.mediaType ?? 'ANIME'
    },
    mediaId(row) {
      return row?.entityRef?.externalId ?? row?.externalId ?? row?.sourceId ?? row?.mediaId ?? row?.animeId
    },
    mediaDetailPath(row) {
      if (this.profileList && this.profileOwnerId && row.gameLinks?.privatePage && /^[a-f0-9]{24}$/.test(row._id)) {
        return null
      }
      const aniList = aniListPath(row.mediaType, row.aniListId)
      if (aniList) return aniList
      const type = this.mediaType(row)
      if (row.workId) return mediaPathForId(row.mediaType || type, row.workId)
      const id = this.mediaId(row)
      if (this.profileList && (!id || (!row.firstPartyReading && !MEDIA_TYPES[type]))) return null
      if (row.firstPartyReading) return mediaPathForId('MANGA', id)
      if (this.profileList && ['ANIME', 'MANGA'].includes(type)) return null
      const config = mediaConfig(type)

      return `/${config.path}/${this.mediaId(row)}`
    },
    mediaLabel(row) {
      const type = this.mediaType(row)
      if (!this.profileList) return mediaConfig(type).label
      return row.classifications?.some(kind => ['VN','AVN'].includes(kind)) ? 'Visual novel' : MEDIA_TYPES[type]?.label || type
    },
    progressTotal(row) {
      const total = Number.parseInt(row?.progressTotal ?? row?.totalEpisodes, 10)

      return Number.isNaN(total) || total < 1 ? null : total
    }
  }
}
</script>

<style scoped>
.omni-table {width:100%;table-layout:fixed;border-collapse:collapse;font-size:var(--txt-med)}
th {font-size:var(--txt-small);color:var(--clr-text)}
tr {border-bottom:1px solid var(--clr-border)}
tbody tr:hover {background:var(--clr-secondary-800-5)}
td,th {padding:.45rem .75rem;vertical-align:middle}
.table-img-head {width:4.4rem}
.table-rating-head {width:7rem}
.table-progress-head {width:14rem}
.table-type-head {width:8rem}
.compact .table-img-head {width:3rem}
.compact .table-rating-head {width:5.75rem}
.table-img-row {width:3.5rem;padding-left:0}
.table-img-row img {display:block;width:3.25rem;height:4.6rem;object-fit:cover;border-radius:var(--radius-sm)}
.table-title-row,.table-title-head {text-align:left;overflow-wrap:anywhere}
.table-title-row a {font-weight:600}
@media (hover:hover) { .table-img-row:is(:hover,:focus-within) img {position:relative;z-index:2;transform:scale(2);transform-origin:left center;object-fit:contain} }
.table-title-row a:hover {text-decoration:underline}
.table-title-row small {display:block;font-size:var(--txt-small);margin-top:.35rem}
.table-rating-row,.table-progress-row {width:1%;white-space:nowrap;text-align:center}
.compact td,.compact th {padding:.35rem .2rem}
.compact .table-img-row img {width:2.5rem;height:3.55rem}
.compact .table-img-row {width:2.6rem}
input:disabled,select:disabled {opacity:1;color:var(--clr-text)}
input:disabled {border:0;padding:0;text-align:right;width:3rem}
.rating-dropdown:focus-visible {outline:2px solid var(--clr-accent-400)}

.sort-column {
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
  padding: .5rem .25rem;
}

.addIcon {
  cursor: pointer;
  padding: 0 .5rem;
}

.slash,
.totalEps {
  user-select: none;
}

.rating-dropdown {
  width:5rem;max-width:100%;box-sizing:border-box;font:inherit;text-align:center;font-variant-numeric:tabular-nums;
  color: var(--clr-text);
  cursor: pointer;
  padding: .25rem;
  background-color: transparent;
  border-color: var(--clr-border);
  outline: none;
}

.table-type-row {
  width: 1%;
  white-space: nowrap;
  text-align: center;
}

input.rating-dropdown:disabled {
  width:5rem;text-align:center;
  border: none;
}

select,
option {
  font-size: var(--txt-med);
}

option {
  text-align: center;
  background-color: var(--clr-bg);
}

.media-progress {
  width: 4.5rem;
  padding: .2rem .5rem;
  color: var(--clr-text);
  background: transparent;
  border: 1px solid var(--clr-border);
}

a {
  text-decoration: none;
  color: var(--clr-text);
  font-size: var(--txt-small);
}
</style>
