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
    media() {
      return mediaConfig(this.mediaType)
    },
  },
  async created() {
    await this.loadMedia()
  },
  watch: {
    async id() {
      await this.loadMedia()
    },
    async mediaType() {
      await this.loadMedia()
    },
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
        const data = await CatalogService.detail(this.media.catalogPath, mediaId, true)

        if (requestId !== this.requestId) {
          return
        }

        if (!data?.id) throw new Error('Missing catalog identity')
        const entityId = `${data?.entityRef?.externalId ?? data?.id}`
        this.dataSetup(data)
        await this.addedCheck(entityId, requestId)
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
      const sourceMaterial = this.media.source === 'ANILIST'
          ? data?.sourceMaterial ?? (data?.source === 'ANILIST' ? null : data?.source) : null
      this.data = {
        ...data,
        mediaType: this.media.type,
        source: this.media.source,
        sourceMaterial,
        progressLabel: this.media.progressLabel,
        progressUnit: this.media.progressUnit,
        progressTotal,
        progressDisplay,
      }

      let startDate = new Date(`${data.startDate?.month ?? '1'}/${data.startDate?.day ?? '11'}/${data.startDate?.year ?? '1111'}`)
      let endDate = new Date(`${data.endDate?.month ?? '1'}/${data.endDate?.day ?? '11'}/${data.endDate?.year ?? '1111'}`)

      if(endDate < new Date('1/12/1111')) {
        endDate = '---'
      } else {
        endDate = endDate.toLocaleDateString('en-US', {
          year:"numeric",
          month:"short",
          day:"numeric"
        })
      }

      if(startDate < new Date('1/12/1111')) {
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
        this.infoEntry('format', data?.format ?? '---'),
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
        this.infoEntry('provider', this.media.source),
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
