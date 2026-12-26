<template>
  <p v-if="failed" role="alert">
    Title details are unavailable. <button type="button" @click="loadMedia">Try again</button>
  </p>
  <p v-else-if="!data.id" role="status">Loading title…</p>
  <MediaComponent v-else
      @refresh-page="refreshPage"
      :refreshing="refreshing"
      :refresh-notice="refreshNotice"
      @update-favorite="updateFavorite"
      @add-to-list="addToList"
      @set-added="setAdded"
      :listItem="listItem"
      :discussions="discussionArr"
      :reviews="reviewArr"
      :favorite="favorite"
      :added="added"
      :data="data"
      :info="infoArr"
  />
</template>

<script>
import MediaComponent from "./MediaComponent.vue"
import MediaListService from "../../services/MediaListService"
import useUser from "../../composables/user"
import ThreadService from "../../services/ThreadService"
import UserService from "../../services/UserService"
import CatalogService from "../../services/CatalogService"
import { axiosAuth } from "../../axiosInterceptor"
import {accountMediaPath} from "../../utils/mediaLinks.js"
import {mediaConfig} from "../../config/mediaTypes.js"

export default {
  name: "MediaDetailView",
  components: {
    MediaComponent
  },
  props: {
    id: [Number, String],
    mediaType: {
      type: String,
      default: 'ANIME',
    },
  },
  data() {
    return {
      data: {},
      failed: false,
      refreshing: false,
      refreshNotice: '',
      infoArr: [],
      added: false,
      favorite: false,
      discussionArr: [],
      reviewArr: [],
      listItem: {},
      requestId: 0,
    }
  },
  computed: {
    mediaKey() {
      return this.mediaType + '/' + this.id
    },
    byOmniListId() {
      return /^[a-f0-9]{24}$/i.test(this.id)
    },
    media() {
      return mediaConfig(this.mediaType)
    },
  },
  async created() {
    await this.loadMedia()
  },
  beforeUnmount() {
    this.requestId++
  },
  watch: {
    mediaKey: 'loadMedia',
  },
  methods: {
    favoriteMediaKey(media = {}) {
      return media?.entityRef?.key
          ?? [
            media?.source ?? this.media.source,
            media?.mediaType ?? this.media.type,
            `${media?.entityRef?.externalId ?? media?.sourceId ?? media?.id ?? ''}`,
          ].filter(Boolean).join(':')
    },
    resetState(requestId) {
      this.requestId = requestId
      this.failed = false
      this.data = {}
      this.infoArr = []
      this.added = false
      this.favorite = false
      this.discussionArr = []
      this.reviewArr = []
      this.listItem = {}
    },
    async loadMedia() {
      this.refreshNotice = ''
      this.refreshing = false
      const requestId = this.requestId + 1
      this.resetState(requestId)
      try {
        const mediaId = `${this.id}`
        const legacy = this.mediaType === 'LEGACY'
        const data = await CatalogService.detail(legacy ? 'works' : this.media.catalogPath, mediaId, !legacy)
        if (requestId !== this.requestId) return
        if (!data?.id) throw new Error('Missing catalog identity')
        if (this.byOmniListId) {
          const path = accountMediaPath(legacy ? data : {...data, id:data.workId})
          if (!path || data.provisional !== false) throw new Error('Invalid media identity')
          if (path !== this.$route.path) {
            await this.$router.replace({path, query:this.$route.query, hash:this.$route.hash})
            return
          }
        }
        const entityId = this.byOmniListId ? data.workId : String(data.entityRef?.externalId ?? data.id)
        this.dataSetup(data)
        if (!this.byOmniListId) await this.addedCheck(entityId, requestId)
        await this.populateReviews(entityId, requestId)
        await this.populateDiscussions(entityId, requestId)
        await this.setFavorite(entityId, requestId)
      } catch {
        if (requestId === this.requestId) this.failed = true
      }
    },
    async refreshPage() {
      if (this.refreshing || !this.added || !this.data?.workId) return
      const requestId = this.requestId
      this.refreshing = true
      this.refreshNotice = ''
      try {
        const path = '/api/catalog/' + this.media.catalogPath + '/' + encodeURIComponent(this.id) + '/refresh'
        const {data} = await axiosAuth.post(path)
        if (this.requestId !== requestId || data.workId !== this.data.workId) return
        this.dataSetup(data)
        this.refreshNotice = data.archive?.artworkPending ? 'Details saved. Some artwork will retry.' : 'Page details saved.'
      } catch {
        if (this.requestId === requestId) this.refreshNotice = 'Refresh unavailable. Showing the last saved details.'
      } finally {
        if (this.requestId === requestId) this.refreshing = false
      }
    },
    async setFavorite(mediaId, requestId = this.requestId) {
      const {getUser} = useUser()
      const {user} = getUser().value
      const targetKey = this.favoriteMediaKey({
        mediaType: this.media.type,
        source: this.media.source,
        id: mediaId,
        entityRef: this.data?.entityRef,
      })
      const mediaFavorites = user?.userProfile?.favorites?.mediaFavorites
          ?.map(({media}) => media) ?? []
      const legacyFavorites = user?.userProfile?.favorites?.animeFavorites
          ?.map(({anime}) => anime) ?? []
      const filter = [...mediaFavorites, ...legacyFavorites]
          .filter(media => this.favoriteMediaKey(media) === targetKey)
      if(filter?.length > 0 && requestId === this.requestId) {
        this.favorite = true
      }
    },
    async populateDiscussions(id, requestId = this.requestId) {
      try {
        const res = await ThreadService.getDiscussionsByMedia(this.media.type, id)
        if(res && requestId === this.requestId) {
          this.discussionArr = res
        }
      } catch(err) {
        console.log(err.message)
      }
    },
    async populateReviews(id, requestId = this.requestId) {
      try {
        const res = await ThreadService.getReviewsByMedia(this.media.type, id)
        if(res && requestId === this.requestId) {
          this.reviewArr = res
        }
      } catch(err) {
        console.log(err.message)
      }
    },
    setAdded(val) {
      this.added = val
      if (!val) this.listItem = {}
    },
    async updateFavorite(val) {
      try {
        const {getUser} = useUser()
        const {user} = getUser().value
        if(user?._id) {
          if(val === true) {
            await UserService.updateUser(user?._id, {addFavorite: this.data})
            this.favorite = val
          } else if (val === false) {
            await UserService.updateUser(user?._id, {removeFavorite: this.data})
            this.favorite = val
          }
        }
      } catch(err) {
        console.log(err.message)
      }
    },
    async addToList(data) {
      try {
        const res = await MediaListService.createMediaListItem(data)
        if(res.status === 201 || res.status === 200) {
          if (res.data.binding?.mediaId) this.data.workId = res.data.binding.mediaId
          this.listItem = res.data
          this.added = true
        }
      } catch (err) {
        console.log(err.message)
      }
    },
    async addedCheck(id, requestId = this.requestId) {
      try {
        const {getUser} = useUser()
        const {user} = getUser().value
        if(user?._id) {
          const mediaId = `${id}`
          const listItem = await MediaListService.getUserMediaListItem(user?._id, this.media.type, mediaId)
          const listExternalId = `${listItem?.entityRef?.externalId ?? listItem?.externalId ?? listItem?.mediaId ?? listItem?.animeId ?? ''}`
          if(listItem && requestId === this.requestId && listExternalId === mediaId) {
            this.added = true
            this.listItem = listItem
          }
        }
      } catch(err) {
        console.log(err.message)
      }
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
    aniListProgressDisplay(data) {
      if (this.media.type !== 'ANIME' || !data?.nextAiringEpisode?.episode) {
        return null
      }

      const episode = data.nextAiringEpisode.episode
      const total = data.episodes && data.episodes >= episode ? `/${data.episodes}` : ''
      const airDate = this.formatAiringDate(data.nextAiringEpisode.airingAt)
      const airDateLabel = airDate ? ` airing ${airDate}` : ''

      return `${episode}${total}${airDateLabel}`
    },
    animeAiringDate(data) {
      if (this.media.type !== 'ANIME') {
        return null
      }

      return this.formatAiringDate(data?.nextAiringEpisode?.airingAt)
    },
    infoEntry(title, values) {
      const cleanValues = (Array.isArray(values) ? values : [values])
          .filter(value => value !== undefined && value !== null && value !== '' && value !== '---')
          .map(value => ({ value }))

      return cleanValues.length ? { title, values: cleanValues } : null
    },
    nodeValues(edges = [], predicate = () => true) {
      return edges
          .filter(predicate)
          .map(edge => edge?.node?.name)
          .filter(Boolean)
    },
    topAniListTags(data) {
      return (data?.tags ?? [])
          .filter(tag => !tag.isMediaSpoiler)
          .sort((a, b) => b.rank - a.rank)
          .slice(0, 8)
          .map(tag => tag.name)
    },
    externalLinkValues(data) {
      return (data?.externalLinks ?? [])
          .slice(0, 6)
          .map(link => link?.site)
          .filter(Boolean)
    },
    providerFactEntries(data) {
      return (data?.mediaFacts ?? [])
          .map(({title, value}) => this.infoEntry(title, value))
          .filter(Boolean)
    },
    dataSetup(data) {
      const progressTotal = data?.progressTotal ?? data?.[this.media.totalField] ?? 0
      const progressDisplay = data?.progressDisplay && data.progressDisplay !== '---'
          ? data.progressDisplay : this.aniListProgressDisplay(data) ?? (progressTotal > 0 ? progressTotal : null)
      const source = this.byOmniListId ? data.source : this.media.source
      const sourceMaterial = source === 'ANILIST'
          ? data?.sourceMaterial ?? (data?.source === 'ANILIST' ? null : data?.source) : null
      this.data = {
        ...data,
        byOmniListId: this.byOmniListId,
        ...(this.byOmniListId && {
          id:data.workId,
          linkedSources:data.externalRefs,
          entityRef:{provider:'OMNILIST',domain:this.media.type,externalId:data.workId,
            key:['OMNILIST',this.media.type,data.workId].join(':')},
        }),
        mediaType: this.media.type,
        source,
        sourceMaterial,
        progressLabel: this.media.progressLabel,
        progressUnit: this.media.progressUnit,
        progressTotal,
        progressDisplay,
      }

      let startDate = new Date(`${data.startDate?.month ?? '1'}/${data.startDate?.day ?? '11'}/${data.startDate?.year ?? '1111'}`)
      let endDate = new Date(`${data.endDate?.month ?? '1'}/${data.endDate?.day ?? '11'}/${data.endDate?.year ?? '1111'}`)

      if(!data.endDate?.year || endDate < new Date('1/12/1111')) {
        endDate = '---'
      } else {
        endDate = endDate.toLocaleDateString('en-US', {
          year:"numeric",
          month:"short",
          day:"numeric"
        })
      }

      if(!data.startDate?.year || startDate < new Date('1/12/1111')) {
        startDate = '---'
      } else {
        startDate = startDate.toLocaleDateString('en-US', {
          year:"numeric",
          month:"short",
          day:"numeric"
        })
      }

      const studios = this.nodeValues(data.studios?.edges, edge => edge?.isMain === true)
      const producers = this.nodeValues(data.studios?.edges, edge => edge?.isMain === false)
      const genres = data.genres ?? []
      const synonyms = data.synonyms ?? []
      const tags = this.topAniListTags(data)
      const externalLinks = this.externalLinkValues(data)
      const animeAiringAt = this.animeAiringDate(data)
      const progressInfo = [
        this.infoEntry(this.media.progressLabel.toLowerCase(), progressDisplay ?? data?.[this.media.totalField] ?? '---'),
      ].filter(Boolean)

      if (this.media.type === 'MANGA') {
        progressInfo.push(this.infoEntry('volumes', data?.volumes ?? '---'))
      }

      const anilistAnimeInfo = this.media.type === 'ANIME'
          ? [
            this.infoEntry('duration', data?.duration ? `${data.duration}m` : '---'),
            this.infoEntry('airing at', animeAiringAt),
            this.infoEntry('season', data?.season ?? '---'),
            this.infoEntry('studios', studios),
            this.infoEntry('producers', producers),
            this.infoEntry('source material', sourceMaterial),
            this.infoEntry('country of origin', data?.countryOfOrigin),
            this.infoEntry('tags', tags),
            this.infoEntry('hashtag', data?.hashtag ?? '---'),
          ].filter(Boolean)
          : []
      const mangaInfo = this.media.type === 'MANGA'
          ? [
            this.infoEntry('source material', sourceMaterial),
            this.infoEntry('country of origin', data?.countryOfOrigin),
            this.infoEntry('tags', tags),
            this.infoEntry('external links', externalLinks),
          ].filter(Boolean)
          : []
      const movieInfo = this.media.type === 'MOVIE'
          ? [
            this.infoEntry('runtime', data?.runtime ? `${data.runtime}m` : '---'),
            this.infoEntry('studios', producers),
          ].filter(Boolean)
          : []
      const tvInfo = this.media.type === 'TV'
          ? [
            this.infoEntry('runtime', data?.runtime ? `${data.runtime}m` : '---'),
            this.infoEntry('seasons', data?.numberOfSeasons ?? '---'),
            this.infoEntry('networks', producers),
          ].filter(Boolean)
          : []

      this.infoArr = [
        this.infoEntry('format', data?.format || data.kind),
        ...progressInfo,
        this.infoEntry('status', data?.status ?? '---'),
        this.infoEntry('start date', startDate),
        this.infoEntry('end date', endDate),
        this.infoEntry('average score', data?.averageScore ?? '---'),
        this.infoEntry('mean score', data?.meanScore ?? '---'),
        this.infoEntry('popularity', data?.popularity ?? '---'),
        this.infoEntry('favorites', data?.favourites ?? '---'),
        ...anilistAnimeInfo,
        ...mangaInfo,
        ...movieInfo,
        ...tvInfo,
        ...this.providerFactEntries(data),
        this.infoEntry('creators', (data.creators || []).map(credit => credit.role ? credit.name + ' (' + credit.role + ')' : credit.name)),
        this.infoEntry('provider', source),
        this.infoEntry('genres', genres),
        this.infoEntry('romaji', data?.title?.romaji ?? '---'),
        this.infoEntry('english', data?.title?.english ?? '---'),
        this.infoEntry('native', data?.title?.native ?? '---'),
        this.infoEntry('synonyms', synonyms),
      ].filter(Boolean)
    }
  }
}
</script>
