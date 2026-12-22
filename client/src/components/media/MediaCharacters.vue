<template>
  <div class="credit-section-header">
    <h2>{{ heading }}</h2>
    <label v-if="languages.length" class="voice-language">Voice language
      <select v-model="voiceLanguage"><option value="">All languages</option><option v-for="language in languages" :key="language" :value="language">{{ language }}</option></select>
    </label>
  </div>
  <div class="character-cards">
    <div class="character-card"
         v-for="character in characterSlice"
         :key="character?.node?.id ?? character?.node?.name?.userPreferred">
      <component :is="character.node?.profilePath ? 'router-link' : 'div'" class="image-link" :to="character.node?.profilePath ? character.node.profilePath : undefined">
      <img class="image"
           :src="imageSrc(character?.node?.image?.medium, 'avatar', character?.node?.name?.userPreferred)"
           :alt="character?.node?.name?.userPreferred"
           @error="setFallbackImage($event, 'avatar', character?.node?.name?.userPreferred)">
      </component>
      <component :is="character.node?.profilePath ? 'router-link' : 'div'" class="title" :to="character.node?.profilePath ? character.node.profilePath : undefined"><h3>{{character?.node?.name?.userPreferred}}</h3></component>
      <router-link v-if="character.characterPath" class="role" :to="character.characterPath">{{ character.role || 'Role details' }}</router-link>
      <p v-else class="role">{{character?.role}}</p>
      <div v-if="voicesFor(character).length" class="voice-actors">
        <router-link v-for="actor in voicesFor(character)" :key="actor.id" class="voice-actor" :to="actor.profilePath">
          <img :src="imageSrc(actor.image?.medium, 'avatar', actor.name?.userPreferred)" :alt="actor.name?.userPreferred" loading="lazy" @error="setFallbackImage($event, 'avatar', actor.name?.userPreferred)">
          <span>{{ actor.name?.userPreferred }}<small>{{ actor.languageV2 }}</small></span>
        </router-link>
      </div>
    </div>
  </div>
</template>

<script>
import {imageOrFallback, useFallbackImage} from "../../utils/fallbackImages";

export default {
  name: "MediaCharacters",
  props: {
    heading: {type: String, default: 'Characters'},
    section: String,
    characters: Array,
  },
  data() {
    return {
      voiceLanguage: '',
    }
  },
  computed: {
    characterSlice() {
      return this.section === 'characters' ? this.characters : this.characters?.slice(0, 6)
    },
    languages() { return [...new Set((this.characters ?? []).flatMap(character => (character.voiceActors ?? []).map(actor => actor.languageV2).filter(Boolean)))].sort() },
  },
  methods: {
    voicesFor(character) {
      const language = this.languages.includes(this.voiceLanguage) ? this.voiceLanguage : ''
      return (character.voiceActors ?? []).filter(actor => actor.profilePath && (!language || actor.languageV2 === language))
    },
    imageSrc(src, type, label) {
      return imageOrFallback(src, type, label)
    },
    setFallbackImage(event, type, label) {
      useFallbackImage(event, type, label)
    },
  }
}
</script>

<style scoped>
.credit-section-header { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 1rem; }
.voice-language { display: flex; align-items: center; gap: .5rem; font-size: var(--txt-small); }
.voice-language select { color: var(--clr-text); background: var(--clr-bg); border: 1px solid var(--clr-border); border-radius: var(--radius-sm); padding: .35rem; }
a { color: inherit; text-decoration: none; } a:hover { text-decoration: underline; } a:focus-visible { outline: 2px solid var(--clr-accent-400); outline-offset: 3px; }
.image-link { grid-area: img; }
.voice-actors { grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: .75rem; justify-self: stretch; }
.voice-actor { display: flex; gap: .5rem; align-items: center; font-size: var(--txt-small); }
.voice-actor img { width: 2rem; height: 2.5rem; object-fit: cover; border-radius: var(--radius-xs); }
.voice-actor small { display: block; font-size: .7rem; }
.character-cards {
  display: flex;
  flex-wrap: wrap;
  gap: 2rem;
  max-width: 75rem;
}
.character-card {
  flex: 1 1 30%;
  display: grid;
  grid-template-columns: max-content 1fr;
  justify-items: end;
  grid-template-areas:
      'img title'
      'img role';
  gap: 1rem;
  padding: 1rem;
  background-color: var(--clr-secondary-800-5);
  border-radius: var(--radius);
  min-width: min(25ch, 100%);
  max-width: 100%;
}
.character-card .image {
  grid-area: img;
  aspect-ratio: 1 / 1.5;
  max-height: 100px;
  border-radius: var(--radius);
}
.character-card .title {
  grid-area: title;
}
.character-card .role {
  grid-area: role;
}
</style>
