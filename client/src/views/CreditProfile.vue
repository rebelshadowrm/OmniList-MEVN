<template>
  <section class="credit-profile">
    <p v-if="loading" class="profile-message" role="status">Loading profile…</p>
    <div v-else-if="error" class="profile-message" role="alert">
      <p>{{ error }}</p>
      <button type="button" @click="loadProfile()">Try again</button>
    </div>
    <div v-else-if="profile" class="profile-layout">
      <header class="profile-heading">
        <p class="profile-kind">{{ profile.kind === 'character' ? 'Character' : profile.facts.find(fact => ['Known for', 'Occupations'].includes(fact.label))?.value || 'Person' }}</p>
        <h1>{{ profile.name }}</h1>
        <p v-if="profile.nativeName && profile.nativeName !== profile.name" class="native-name">{{ profile.nativeName }}</p>
      </header>
      <aside class="profile-sidebar">
        <img class="profile-portrait" :src="picture(profile.image, 'avatar', profile.name)" :alt="profile.name" @error="fallback($event, 'avatar', profile.name)">
        <dl class="profile-facts">
          <template v-for="fact in profile.facts" :key="fact.label"><dt>{{ fact.label }}</dt><dd>{{ fact.value }}</dd></template>
        </dl>
        <div class="profile-links">
          <a v-for="link in profile.links" :key="link.url" :href="link.url" target="_blank" rel="noopener noreferrer">View on {{ link.name }}</a>
        </div>
        <div v-if="profile.aliases.length" class="profile-aliases"><h2>Also known as</h2><p v-for="alias in profile.aliases" :key="alias">{{ alias }}</p></div>
      </aside>
      <div class="profile-biography"><h2>{{ profile.kind === 'character' ? 'About' : 'Biography' }}</h2><p>{{ profile.description || 'No biography is available yet.' }}</p></div>
      <div class="profile-credits">
        <nav class="credit-tabs" aria-label="Credit categories">
          <button v-for="(group, key) in profile.groups" :key="key" type="button" :aria-pressed="activeGroup === key" @click="activeGroup = key">{{ group.label }}</button>
        </nav>
        <div v-if="languages.length && profile.kind === 'character'" class="credit-controls">
          <label for="voice-language">Voice language</label>
          <select id="voice-language" v-model="language"><option value="">All languages</option><option v-for="value in languages" :key="value" :value="value">{{ value }}</option></select>
        </div>
        <div class="credit-grid">
          <article v-for="item in currentGroup?.items ?? []" :key="item.key" class="profile-credit">
            <router-link class="credit-art" :to="item.path"><img :src="picture(item.image, 'poster', item.title)" :alt="item.title" loading="lazy" @error="fallback($event, 'poster', item.title)"></router-link>
            <div class="credit-information">
              <router-link class="credit-title" :to="item.path">{{ item.title }}</router-link>
              <p class="credit-type">{{ mediaLabel(item.mediaType) }}<template v-if="item.year"> · {{ item.year }}</template></p>
              <router-link v-if="item.characterPath" class="credit-role" :to="item.characterPath">{{ item.role || 'Character role' }}</router-link>
              <p v-else-if="item.role" class="credit-role">{{ item.role }}</p>
              <router-link v-for="person in visibleConnections(item)" :key="person.path" class="credit-connection" :to="person.path">
                <img :src="picture(person.image, 'avatar', person.name)" :alt="person.name" loading="lazy" @error="fallback($event, 'avatar', person.name)">
                <span>{{ person.name }}<small v-if="person.language">{{ person.language }}</small></span>
              </router-link>
            </div>
          </article>
        </div>
        <p v-if="!currentGroup?.items.length" class="credit-empty">No credits to show.</p>
        <p v-if="moreError" role="alert">{{ moreError }}</p>
        <button v-if="currentGroup?.pageInfo.hasNextPage" type="button" class="load-credits" :disabled="loadingMore" @click="loadMore">{{ loadingMore ? 'Loading…' : 'Load more credits' }}</button>
      </div>
    </div>
  </section>
</template>

<script>
import {requestCatalog} from '../services/CatalogService'
import {imageOrFallback, useFallbackImage} from '../utils/fallbackImages'
import {creditApiPath, mergeCreditGroups, initialCreditGroup} from '../utils/creditProfiles'

export default {
  name: 'CreditProfile',
  props: {provider: String, kind: String, id: [String, Number], mediaType: String, mediaId: [String, Number]},
  data: () => ({profile: null, loading: true, loadingMore: false, error: '', moreError: '', activeGroup: '', language: '', page: 1,
    requestId: 0}),
  computed: {
    identity() { return [this.provider, this.kind, this.id, this.mediaType, this.mediaId].join(':') },
    currentGroup() { return this.profile?.groups[this.activeGroup] },
    languages() { return [...new Set(Object.values(this.profile?.groups ?? {}).flatMap(group => group.items.flatMap(item => item.connections.map(person => person.language).filter(Boolean))))].sort() },
  },
  created() { this.loadProfile() },
  watch: {
    identity() { this.loadProfile() },
  },
  beforeUnmount() { this.requestId++ },
  methods: {
    picture: imageOrFallback,
    fallback: useFallbackImage,
    mediaLabel(type) { return {ANIME: 'Anime', MANGA: 'Manga', MOVIE: 'Movie', TV: 'TV'}[type] ?? type },
    visibleConnections(item) { return item.connections.filter(person => !this.language || !person.language || person.language === this.language) },
    async loadProfile() {
      const requestId = ++this.requestId
      this.profile = null
      this.loading = true
      this.loadingMore = false
      this.error = ''
      this.moreError = ''
      this.page = 1
      try {
        const profile = await requestCatalog(creditApiPath(this), {page: 1})
        if (requestId !== this.requestId) return
        this.profile = profile
        this.activeGroup = initialCreditGroup(profile)
        this.language = this.languages.includes('Japanese') ? 'Japanese' : ''
      } catch (err) { if (requestId === this.requestId) this.error = err.message }
      finally { if (requestId === this.requestId) this.loading = false }
    },
    async loadMore() {
      if (this.loadingMore || !this.currentGroup?.pageInfo.hasNextPage) return
      const requestId = this.requestId
      this.loadingMore = true
      this.moreError = ''
      try {
        const profile = await requestCatalog(creditApiPath(this), {page: this.page + 1})
        if (requestId !== this.requestId) return
        this.profile.groups = mergeCreditGroups(this.profile.groups, profile.groups)
        this.page++
      } catch (err) { if (requestId === this.requestId) this.moreError = err.message }
      finally { if (requestId === this.requestId) this.loadingMore = false }
    },
  },
}
</script>

<style scoped>
.credit-profile { width: 100%; max-width: 82rem; margin: auto; padding: 1.5rem 2rem 3rem; }
.profile-layout { display: grid; grid-template-columns: 14rem minmax(0, 1fr); grid-template-rows: max-content max-content minmax(0, 1fr); grid-template-areas: 'aside heading' 'aside bio' 'aside credits'; gap: 1.5rem 2.5rem; }
.profile-heading { grid-area: heading; padding-block: .5rem; }
h1 { font-size: clamp(1.75rem, 3vw, 2.5rem); line-height: 1.2; }
.profile-kind, .native-name { font-size: var(--txt-small); margin-block: .5rem; }
.profile-sidebar { grid-area: aside; min-width: 0; }
.profile-portrait { width: 100%; aspect-ratio: 2 / 3; object-fit: cover; border-radius: var(--radius); background: var(--clr-secondary-800-5); }
.profile-facts { margin-top: 1.25rem; font-size: var(--txt-small); }
dt { font-weight: 600; margin-top: .9rem; } dd { margin: .2rem 0 0; overflow-wrap: anywhere; }
.profile-links { display: grid; gap: .5rem; margin-top: 1.25rem; font-size: var(--txt-small); }
.profile-aliases { margin-top: 1.5rem; font-size: var(--txt-small); overflow-wrap: anywhere; }
.profile-aliases h2 { font-size: inherit; margin-bottom: .5rem; }
.profile-biography { grid-area: bio; min-width: 0; padding-bottom: 1rem; }
.profile-biography h2 { font-size: var(--txt-med); margin-bottom: .75rem; }
.profile-biography p { white-space: pre-line; line-height: 1.7; overflow-wrap: anywhere; }
.profile-credits { grid-area: credits; min-width: 0; }
.credit-tabs { display: flex; flex-wrap: wrap; gap: .5rem; border-bottom: 1px solid var(--clr-border); margin-bottom: 1rem; padding-bottom: .75rem; }
button, select { color: var(--clr-text); background: var(--clr-bg); border: 1px solid var(--clr-border); border-radius: var(--radius-sm); padding: .5rem .75rem; }
button { cursor: pointer; } button:disabled { opacity: .6; cursor: wait; }
.credit-tabs button[aria-pressed='true'] { border-color: var(--clr-accent-400); background: var(--clr-secondary-800-5); }
.credit-controls { display: flex; gap: .75rem; align-items: center; flex-wrap: wrap; margin-bottom: 1.25rem; font-size: var(--txt-small); }
.credit-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 20rem), 1fr)); gap: 1rem; }
.profile-credit { display: grid; grid-template-columns: 5rem minmax(0, 1fr); gap: 1rem; background: var(--clr-secondary-800-5); border: 1px solid var(--clr-border); border-radius: var(--radius); overflow: hidden; }
.credit-art img { width: 100%; aspect-ratio: 2 / 3; object-fit: cover; }
.credit-information { padding: .65rem .65rem .65rem 0; min-width: 0; }
.credit-title { display: block; font-weight: 600; font-size: var(--txt-small); }
.credit-type, .credit-role { font-size: var(--txt-small); margin-top: .4rem; }
.credit-role { display: block; }
.credit-connection { display: flex; gap: .5rem; align-items: center; margin-top: .75rem; font-size: var(--txt-small); }
.credit-connection img { width: 2rem; height: 2.5rem; object-fit: cover; border-radius: var(--radius-xs); }
.credit-connection small { display: block; font-size: .7rem; margin-top: .15rem; }
a { color: inherit; text-decoration: none; } a:hover { text-decoration: underline; } a:focus-visible, button:focus-visible, select:focus-visible { outline: 2px solid var(--clr-accent-400); outline-offset: 3px; }
.profile-message { padding: 4rem 1rem; text-align: center; } .profile-message button { margin-top: 1rem; }
.credit-empty { padding: 1.5rem 0; } .load-credits { margin-top: 1.5rem; }
@media (max-width: 48rem) {
  .credit-profile { padding: 1rem; }
  .profile-layout { grid-template-columns: minmax(0, 1fr); grid-template-rows: repeat(4, max-content); grid-template-areas: 'heading' 'aside' 'bio' 'credits'; gap: 1.5rem; }
  .profile-sidebar { display: grid; grid-template-columns: 8rem minmax(0, 1fr); align-items: start; gap: 1rem; }
  .profile-portrait { grid-row: span 3; }
  .profile-facts, .profile-links, .profile-aliases { margin-top: 0; grid-column: 2; }
  dt:first-child { margin-top: 0; }
}
</style>
