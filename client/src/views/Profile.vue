<template>
  <section id="profile">
    <header>
      <ProfileHeader
          :username="name"
          :img="img"
          :img-alt="imgAlt"
          :background-image="bgImg"
      />
      <ProfileNav :active="section" :wrap="compact" :compare="canCompare" v-bind="signedIn ? {} : {sections: [['mediaList', 'List']]}"
                  @active="activeSection"/>
    </header>
    <div class="content">
      <p v-if="loading && $route.query.section === 'compare'" role="status">Loading profile…</p>
      <ProfileOverview v-else-if="section === 'overview'"/>
      <ProfileCompare v-if="section === 'compare'" :key="username" :username="username"/>
      <ProfileMediaList v-if="section === 'mediaList'" :rows="mediaList" :owner-id="ownerId"
                        :loading="loading" :failed="failed" :compact="compact"/>
      <ProfileFavorites v-if="section === 'favorites'"/>
      <ProfileSocials v-if="section === 'socials'"/>
      <ProfileReviews v-if="section === 'reviews'"/>
      <ProfileDiscussions v-if="section === 'discussions'"/>
    </div>
  </section>
</template>

<script>
import {axiosAuth} from "../axiosInterceptor"
import ProfileHeader from "../components/profile/ProfileHeader.vue"
import ProfileNav from "../components/profile/ProfileNav.vue"
import ProfileOverview from "../components/profile/ProfileOverview.vue";
import ProfileMediaList from "../components/profile/ProfileMediaList.vue";
import ProfileCompare from "../components/profile/ProfileCompare.vue";
import ProfileFavorites from "../components/profile/ProfileFavorites.vue";
import ProfileDiscussions from "../components/profile/ProfileDiscussions.vue";
import ProfileSocials from "../components/profile/ProfileSocials.vue";
import ProfileReviews from "../components/profile/ProfileReviews.vue";
import useTheme from "../composables/theme";
import useUser from "../composables/user";
import {includeAdultGames} from "../utils/gameVisibility";
import {imageOrFallback} from "../utils/fallbackImages";

export default {
  name: "Profile",
  components: {
    ProfileDiscussions,
    ProfileReviews,
    ProfileSocials,
    ProfileFavorites,
    ProfileMediaList,
    ProfileCompare,
    ProfileOverview,
    ProfileHeader,
    ProfileNav,
  },
  props: {
    username: String,
  },
  data() {
    return {
      mediaList: [],
      ownerId: null,
      loading: true,
      failed: false,
      loadVersion: 0,
      name: '',
      img: '',
      imgAlt: '',
      bgImg: '',
      activeTab: 'overview',
      viewport: null,
      compact: false,
    }
  },
  computed: {
    sessionOwner() { return useUser().getUser().value.user?._id },
    signedIn() { return useUser().getIsLoggedIn().value },
    canCompare() { return this.signedIn && !this.ownerId && !this.loading && !this.failed },
    section() {
      if (this.canCompare && this.$route.query.section === 'compare') return 'compare'
      return !this.signedIn || this.$route.query.section === 'list' ? 'mediaList' : this.activeTab
    },
  },
  watch: {
    sessionOwner() { this.loadProfile(this.username) },
    username: {
      immediate: true,
      handler(username) { this.loadProfile(username) },
    },
  },
  mounted() {
    this.viewport = window.matchMedia('(max-width: 42rem)')
    this.updateViewport(this.viewport)
    this.viewport.addEventListener('change', this.updateViewport)
  },
  beforeUnmount() {
    this.viewport?.removeEventListener('change', this.updateViewport)
  },
  methods: {
    updateViewport(media) { this.compact = media.matches },
    activeSection(section) {
      const query = section === 'mediaList' ? 'list' : section === 'compare' ? 'compare' : null
      this.activeTab = query ? 'overview' : section
      if (query && this.$route.query.section !== query) {
        this.$router.replace({query: {section: query}})
      } else if (!query && this.$route.query.section) {
        this.$router.replace({query: {}})
      }
    },
    async loadProfile(username) {
      if (!username) return

      const version = ++this.loadVersion
      this.loading = true
      this.failed = false
      this.mediaList = []
      this.ownerId = null
      try {
        const {data} = await axiosAuth.get('/api/profile/' + encodeURIComponent(username),
          {params: {includeAdult: this.signedIn && includeAdultGames()}})
        if (version !== this.loadVersion) return
        this.mediaList = data.rows
        this.ownerId = data.isOwner ? data.profile._id : null
        this.updateProfile(data.profile)
      } catch {
        if (version !== this.loadVersion) return
        this.failed = true
        this.updateProfile(null)
      } finally {
        if (version === this.loadVersion) this.loading = false
      }
    },
    updateProfile(user) {
      this.name = user?.userName || 'Not Found'
      this.img = imageOrFallback(user?.img, 'avatar', this.name)
      this.imgAlt = user?.imgAlt ?? 'profile image'
      this.bgImg = imageOrFallback(user?.bgImg, 'banner', this.name)
      const {applyTheme} = useTheme()
      const colors = user?.userPreferences?.themes?.profileTheme
      applyTheme(colors)
    },
  },
  beforeRouteLeave(to, from, next) {
    const {getLocalColors, applyTheme} = useTheme()
    const colors = getLocalColors()
    applyTheme(colors)
    next()
  }
}
</script>

<style scoped>
.content {
  margin-inline: auto;
  padding: 1.5rem 2rem;
}
@media (max-width: 42rem) {
  .content { padding: 1rem .75rem; }
}
</style>
