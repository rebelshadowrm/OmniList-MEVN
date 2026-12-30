<template>
  <div class="media-grid">
    <img class="hero-img"
         :src="imageSrc(data?.bannerImage, 'banner', mediaTitle)"
         :alt="mediaTitle"
         @error="setFallbackImage($event, 'banner', mediaTitle)">
    <div class="text">
      <h1 class="title">{{ mediaTitle }}</h1>
      <div class="description">{{ synopsis || 'No synopsis available yet.' }}</div>
    </div>
    <div class="card">
      <img class="card-img"
           :src="imageSrc(data?.coverImage?.large, 'poster', mediaTitle)"
           :alt="mediaTitle"
           @error="setFallbackImage($event, 'poster', mediaTitle)">
      <slot name="actions">
      <div class="btn-container">
        <MediaTracking v-if="isLoggedIn && media.type !== 'GAME'" :edition="data" />
        <div v-else class="account-action">
          <router-link to="/login">Log in or create an account to add this to your list.</router-link>
        </div>
      </div>
      <div v-if="isLoggedIn"
           @click="toggleFavorite"
           :class="favorite ? 'favorite favorited' : 'favorite'">
        <i class="fas fa-heart"></i>
      </div>
      </slot>
    </div>
    <MediaPageNav :has-characters="Boolean(data?.characters?.edges?.length)" :has-staff="Boolean(data?.staff?.edges?.length)"
                  :screen-credits="['MOVIE', 'TV'].includes(media.type)" @active="activeSection" class="nav"/>
    <div class="content">
      <MediaAside class="aside"
                  :infos="asideInfo"
      />
      <div class="main">
        <slot name="tracking" />
        <MediaCharacters v-if="data?.characters?.edges?.length && (section === 'overview' || section === 'characters')"
                         :heading="['MOVIE', 'TV'].includes(media.type) ? 'Cast' : 'Characters'"
                         :section="section" :characters="data?.characters?.edges"/>
        <MediaStaff v-if="data?.staff?.edges?.length && (section === 'overview' || section === 'staff')"
                    :heading="['MOVIE', 'TV'].includes(media.type) ? 'Crew' : 'Staff'"
                    :section="section" :staff="data?.staff?.edges"/>
        <MediaReviews v-if="section === 'overview' || section === 'reviews'"
                      :section="section"
                      :reviews="reviews"
                      :subject="mediaTitle"
                      :entity-ref="data?.entityRef"
                      :subject-id="subjectId"
                      :media-type="media.type"
                      :source="data?.entityRef?.provider || media.source"
                      :is-authenticated="isLoggedIn && !data.providerPreview"/>
        <MediaDiscussions v-if="section === 'overview' || section === 'discussions'"
                          :section="section"
                          :discussions="discussions"
                          :subject="mediaTitle"
                          :entity-ref="data?.entityRef"
                          :subject-id="subjectId"
                          :media-type="media.type"
                          :source="data?.entityRef?.provider || media.source"
                          :is-authenticated="isLoggedIn && !data.providerPreview"/>
      </div>
    </div>
  </div>
</template>

<script>
import MediaTracking from "./MediaTracking.vue"
import MediaPageNav from "./MediaNav.vue";
import MediaAside from "./MediaAside.vue";
import MediaCharacters from "./MediaCharacters.vue";
import MediaReviews from "./MediaReviews.vue";
import MediaStaff from "./MediaStaff.vue"
import {mediaAttributions} from '../../utils/mediaAttribution.js'
import MediaDiscussions from "./MediaDiscussions.vue";
import useUser from "../../composables/user"
import {mediaConfig} from "../../config/mediaTypes.js";
import {imageOrFallback, useFallbackImage} from "../../utils/fallbackImages";
import {catalogSynopsis} from "../../utils/catalogSynopsis.js";


export default {
  name: "MediaComponent",
  components: {
    MediaTracking,
    MediaDiscussions,
    MediaReviews,
    MediaCharacters,
    MediaAside,
    MediaPageNav,
    MediaStaff
  },
  props: {
    data: Object,
    info: Array,
    favorite: Boolean,
    discussions: Array,
    reviews: Array,
  },
  emits: [
    'update-favorite',
  ],
  data() {
    return {
      section: '',
    }
  },
  computed: {
    asideInfo() {
      const info = this.info ?? []
      if (info.some(item => item.title.toLowerCase() === 'sources')) return info
      const values = mediaAttributions(this.data).map(({name,url})=>({value:name,url}))
      for (const link of this.publicLinks) {
        if (!values.some(value => value.url === link.url)) values.push({value:link.label || new URL(link.url).hostname, url:link.url})
      }
      return values.length ? [{title:'Sources',values}, ...info] : info
    },
    publicLinks() {
      const publication = this.data.publication
      return [...(publication?.references || []), ...(publication?.officialSources || [])].filter(link => {
        try { return new URL(link.url).protocol === 'https:' } catch { return false }
      })
    },
    synopsis() {
      return catalogSynopsis(this.data?.description)
    },
    media() {
      return mediaConfig(this.data?.mediaType)
    },
    subjectId() {
      return this.data?.entityRef?.externalId ?? this.data?.id
    },
    isLoggedIn() {
      const {getIsLoggedIn} = useUser()

      return getIsLoggedIn().value
    },
    mediaTitle() {
      return this?.data?.title?.english ?? this?.data?.title?.romaji ?? this?.data?.title?.native ?? this.data?.title?.userPreferred
    },
  },
  mounted() {
    if (typeof window !== 'undefined') {
      window.scrollTo(0, 0)
    }
  },
  methods: {
    imageSrc(src, type, label) {
      return imageOrFallback(src, type, label)
    },
    setFallbackImage(event, type, label) {
      useFallbackImage(event, type, label)
    },
    activeSection(section) {
      this.section = section
    },
    async toggleFavorite() {
      if (!this.isLoggedIn) {
        return
      }

      this.$emit('update-favorite', !this.favorite)
    },
  }
}
</script>

<style scoped>
.media-grid {
  display: grid;
  grid-template-columns: minmax(1rem,1fr) 215px repeat(8,minmax(0,1fr)) minmax(1rem,1fr);
  grid-template-rows: repeat(2, 17.5vh) minmax(175px, auto) max-content 1fr;
  background-color: var(--clr-secondary-800-5);
  column-gap: 2rem;
  row-gap: .3rem;
}

.nav {
  grid-column: 3 / -2;
  grid-row: 4 / 5;
}

.hero-img {
  grid-column: 1 / -1;
  grid-row: 1 / 3;
  width: 100%;
  height: 35vh;
  object-fit: cover;

}

.text a { margin-inline-end: .75rem; color: var(--clr-primary-400); }

.description {
  white-space: pre-line;
}

.text {
  grid-column: 3 / -2;
  grid-row: 3 / 4;
  max-height: 175px;
  overflow-y: auto;
}

.card {
  grid-column: 2 / 3;
  grid-row: 2 / span 3;
  z-index: 1;
  width: 215px;
  display: grid;
  grid-template-areas:
      'img img'
      'btn fav';
  grid-template-columns: minmax(0, 1fr) 2.5rem;
  gap: .6rem;
}

.card-img {
  max-height: 300px;
  object-fit: cover;
  min-height: 300px;
  max-width: 215px;
  min-width: 215px;
  grid-area: img;
  border-radius: var(--radius-sm);
  filter: drop-shadow(0 0 .75rem hsl(var(--clr-black-800) / .3));
}

.btn-container {
  grid-area: btn;
  grid-column-end:-1;
  min-width: 0;
  align-self: baseline;
}

.account-action {
  max-width: 14rem;
  padding: .5rem;
  border: 1px solid var(--clr-border);
  border-radius: var(--radius-sm);
  background-color: var(--clr-secondary-800-5);
  font-size: var(--txt-small);
}

.account-action a {
  color: var(--clr-primary-400);
  text-decoration: none;
  font-weight: 600;
}

i {
  color: hsl(var(--clr-white-200));
}

.favorite {
  grid-area: fav;
  z-index:2;
  background-color: var(--clr-favorite);
  width: max-content;
  padding: .25rem .5rem;
  border-radius: var(--radius-sm);
  align-self: baseline;
  justify-self: end;
  cursor: pointer;
}

.favorited {
  background-color: transparent;
  cursor: default;
}

.favorited i {
  color: var(--clr-favorite);
  transform: scale(1.75);
}

button {
  padding: .25rem 1.5rem;
  width: 100%;
  background-color: var(--clr-btn-bg);
  color: var(--clr-btn);
  font-size: var(--txt-small);
  font-weight: 500;
  letter-spacing: 1px;
  border-color: var(--clr-border);
  border-radius: var(--radius-sm);
  cursor: pointer;
}

.title {
  font-size: var(--txt-med);
  font-weight: 600;
}

.content {
  grid-column: 1 / -1;
  grid-row: 5;
  display: grid;
  grid-template-columns: minmax(1rem,1fr) 215px repeat(8,minmax(0,1fr)) minmax(1rem,1fr);
  column-gap: 2rem;
  row-gap: .3rem;
  background-color: var(--clr-bg);
  --top-margin: 2rem;
}

.content .aside {
  margin-top: var(--top-margin);
  grid-column: 2 / 3;
  display: flex;
  flex-direction: column;
  width: 215px;
  background-color: var(--clr-secondary-800-5);
  border-radius: var(--radius-xs);
  padding-bottom: 1rem;
}

.content .main {
  min-width:0;
  margin-top: var(--top-margin);
  grid-column: 3 / -2;
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

@media only screen and (max-width: 48.375rem) {
  .media-grid, .content {grid-template-columns:1rem minmax(0,1fr) 1rem; column-gap:0;}
  .media-grid {
    grid-template-rows: 17.5vh repeat(3, max-content) 1fr;
    row-gap: .5rem;
  }

  .favorite {
    place-self: start end;
  }

  .text {
    grid-column: 2 / -2;
    grid-row: 3/4;
  }

  .text a { margin-inline-end: .75rem; color: var(--clr-primary-400); }

.description {font-size:var(--txt-small)}

  .content .aside {
    grid-column: 1 / -1;
    grid-row: 1/2;
    flex-direction: row;
    width: auto;
    overflow-x: auto;
    max-width: calc(100% - 2rem);
    place-self: center;
  }

  .content .main {
    grid-row-start: 2;
    grid-column: 2 / -2;
  }

  .hero-img {
    height: 33vh;
  }

  .card {
    grid-row: 2/3;
    grid-column: 2 / -2;
    grid-template-columns: minmax(65px, 120px) minmax(0, 1fr) max-content;
    grid-template-areas:
      'img btn fav';
    width: auto;
    max-width: 100%;
  }

  .btn-container {
    max-width: 100%;
    align-self: start;
  }

  .card-img {
    width:100%;
    min-height: unset;
    height: 175px;
    max-height: 100%;
    min-width: unset;
    max-width: 100%;
  }

  .nav {
    grid-column: 1 / -1;
    grid-row: 4/5;
    max-width: calc(100% - 2rem);
    place-self: center;
  }
}
</style>
