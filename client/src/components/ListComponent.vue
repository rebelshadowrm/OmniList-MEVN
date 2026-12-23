<template>
  <OmniTable :data="rows"
          sortIconPosition="before">
    <template #head>
      <tr>
        <th v-if="!compact" class="table-img-head" aria-label="Cover"></th>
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
        <td v-if="!compact" class="table-img-row">
          <router-link v-if="mediaDetailPath(row)" :to="mediaDetailPath(row)">
            <img :src="imageSrc(row.image, 'poster', row.title)"
                 :alt="row.title"
                 @error="setFallbackImage($event, 'poster', row.title)">
          </router-link>
        </td>
        <td class="table-title-row">
          <component :is="mediaDetailPath(row) ? 'RouterLink' : 'span'" :to="mediaDetailPath(row)"><template
              v-for="(part, index) in titleParts(row.title)" :key="index"><wbr v-if="index">{{ part }}</template></component>
          <div v-if="compact || showStatus">
            <small>{{ rowSummary(row) }}</small>
            <small v-if="profileOwnerId && row.gameLinks">
              · {{ row.gameLinks.review ? 'Details needed · ' : '' }}{{ row.gameLinks.f95 ? 'F95' : 'No F95' }}
              · {{ row.gameLinks.vndb ? 'VNDB' : 'No VNDB' }}
            </small>
          </div>
        </td>
        <td v-if="!compact" class="table-type-row">
          {{ mediaLabel(row) }}
        </td>
        <td class="table-rating-row">
          <select @change="updateRating(row, $event)"
                  :disabled="!canEdit(row)"
                  :aria-label="'Rating for ' + row.title"
                  name="rating"
                  class="rating-dropdown"
                  :value="ratingValue(row)">
            <option value="0">-</option>
            <option v-if="ratingValue(row) > 0 && !Number.isInteger(ratingValue(row))" :value="ratingValue(row)">{{ ratingValue(row) }}</option>
            <option value="1">1</option>
            <option value="2">2</option>
            <option value="3">3</option>
            <option value="4">4</option>
            <option value="5">5</option>
            <option value="6">6</option>
            <option value="7">7</option>
            <option value="8">8</option>
            <option value="9">9</option>
            <option value="10">10</option>
          </select>
        </td>
        <td v-if="!compact" class="table-progress-row">
          <input @change="progressChange(row, $event)"
                 @keydown.enter.prevent="$event.target.blur()"
                 :disabled="!canEdit(row)"
                 :aria-label="'Progress for ' + row.title"
                 class="media-progress"
                 min="0"
                 inputmode="numeric"
                 type="number"
                 :value="progressValue(row)">
          <span class="slash">&nbsp;/&nbsp;</span>
          <span class="totalEps">{{ progressTotal(row) ?? '-' }}</span>
          <i v-if="canEdit(row)" @click="increase(row)" class="fas fa-plus addIcon"></i>
        </td>
      </tr>
    </template>
  </OmniTable>
</template>

<script>
import useUser from "../composables/user"
import MediaListService from "../services/MediaListService";
import UserService from "../services/UserService";
import {MEDIA_TYPES, mediaConfig} from "../config/mediaTypes.js";
import {aniListPath} from "../utils/mediaLinks.js";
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
  },
  computed: {
    headers() {
      return [['title','Title'], ['type','Type'], ['rating','Rating'], ['progress','Progress']]
        .filter(([key]) => !this.compact || key === 'title' || key === 'rating')
    },
    rows() {
      return this.mediaList ?? this.animeList ?? []
    },
  },
  data: () => ({
    user: {},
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
    rowSummary(row) {
      const status = {planning:'Planning', watching:'Watching', reading:'Reading', playing:'Playing',
        repeating:'Repeating', 'caught-up':'Caught up', completed:'Completed', 'on-hold':'On Hold', paused:'On Hold', dropped:'Dropped'}[row.status]
      const progress = row.progressUnit === 'percent' ? this.progressValue(row) + '%' :
        this.progressTotal(row) ? this.progressValue(row) + '/' + this.progressTotal(row) : null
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
      const progress = Number.parseInt(row?.progress, 10)

      return Number.isNaN(progress) || progress < 1 ? 0 : progress
    },
    async updateRating(row, e) {
      const mediaId = this.mediaId(row)
      const mediaType = this.mediaType(row)
      const rating = Number(e.target.value) || 0
      const owner = this.profileList ? this.profileOwnerId : this.user?._id
      if (owner && this.canEdit(row)) {
        try {
          const data = {rating}
          const res = await MediaListService.updateMediaListItem(owner, mediaType, mediaId, data)
          if (res?.status === 200) {
            row.rating = rating
          }
        } catch (err) {
          console.log(err.message)
        }
      }
    },
    async increase(row) {
      const nextProgress = this.progressValue(row) + 1
      const total = this.progressTotal(row)
      if (typeof total === 'number' && nextProgress > total) return

      const updated = await this.updateListProgress(this.mediaId(row), this.mediaType(row), nextProgress)
      if (updated) {
        row.progress = nextProgress
      }
    },
    async progressChange(row, e) {
      let progress = Number.parseInt(e.target.value, 10)
      if (Number.isNaN(progress) || progress < 0) {
        progress = 0
      }

      const total = this.progressTotal(row)
      if (typeof total === 'number' && progress > total) {
        progress = total
      }

      const updated = await this.updateListProgress(this.mediaId(row), this.mediaType(row), progress)
      row.progress = updated ? progress : this.progressValue(row)
      e.target.value = `${row.progress ?? 0}`
    },
    async updateListProgress(mediaId, mediaType, progress) {
      const owner = this.profileList ? this.profileOwnerId : this.user?._id
      if (owner) {
        try {
          const data = {progress}
          const res = await MediaListService.updateMediaListItem(owner, mediaType, mediaId, data)
          return res?.status === 200
        } catch (err) {
          console.log(err.message)
        }
      }

      return false
    },
    mediaType(row) {
      return row?.entityRef?.domain ?? row?.mediaType ?? 'ANIME'
    },
    mediaId(row) {
      return row?.entityRef?.externalId ?? row?.externalId ?? row?.sourceId ?? row?.mediaId ?? row?.animeId
    },
    mediaDetailPath(row) {
      if (this.profileList && this.profileOwnerId && row.gameLinks?.privatePage && /^[a-f0-9]{24}$/.test(row._id)) {
        return '/library#tracking-' + row._id
      }
      const aniList = aniListPath(row.mediaType, row.aniListId)
      if (aniList) return aniList
      if (row.workId) return `/works/${row.workId}`
      const type = this.mediaType(row)
      const id = this.mediaId(row)
      if (this.profileList && (!id || (!row.firstPartyReading && !MEDIA_TYPES[type]))) return null
      if (row.firstPartyReading) return `/reading/${id}`
      if (this.profileList && ['ANIME', 'MANGA'].includes(type)) return null
      const config = mediaConfig(type)

      return `/${config.path}/${this.mediaId(row)}`
    },
    mediaLabel(row) {
      const type = this.mediaType(row)
      if (!this.profileList) return mediaConfig(type).label
      return row.classifications?.join(' / ') || MEDIA_TYPES[type]?.label || type
    },
    progressTotal(row) {
      const total = Number.parseInt(row?.progressTotal ?? row?.totalEpisodes, 10)

      return Number.isNaN(total) || total < 1 ? null : total
    }
  }
}
</script>

<style scoped>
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
  color: var(--clr-text);
  appearance: none;
  padding: .1rem .6rem .1rem 1.35rem;
  background-color: transparent;
  border-color: var(--border);
  outline: none;
}

.table-type-head,
.table-type-row {
  width: 1%;
  white-space: nowrap;
  text-align: center;
}

select[disabled] {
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
