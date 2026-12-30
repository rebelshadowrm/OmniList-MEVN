<template>
  <div class="credit-section-header">
    <h2>{{ heading }}</h2>
    <label v-if="section === 'characters' && languages.length" class="voice-language">Voice language
      <select v-model="voiceLanguage"><option value="">Default voice</option><option v-for="language in languages" :key="language" :value="language">{{ language }}</option></select>
    </label>
  </div>
  <div class="character-cards">
    <div class="character-card"
         v-for="{character, voices} in credits"
         :key="character?.node?.id ?? character?.node?.name?.userPreferred">
      <component :is="character.node?.profilePath ? 'router-link' : 'div'" class="image-link" :to="character.node?.profilePath ? character.node.profilePath : undefined">
      <img class="image" loading="lazy"
           :src="imageSrc(character?.node?.image?.medium, 'avatar', character?.node?.name?.userPreferred)"
           :alt="character?.node?.name?.userPreferred"
           @error="setFallbackImage($event, 'avatar', character?.node?.name?.userPreferred)">
      </component>
      <component :is="character.node?.profilePath ? 'router-link' : 'div'" class="title" :to="character.node?.profilePath ? character.node.profilePath : undefined"><h3>{{character?.node?.name?.userPreferred}}</h3></component>
      <router-link v-if="character.characterPath" class="role" :to="character.characterPath">{{ character.role || 'Role details' }}</router-link>
      <p v-else class="role">{{character?.role}}</p>
      <div v-if="voices.length" class="voice-actors">
        <router-link :to="voices[0].profilePath" class="voice-actor">
          <span>{{ voices[0].name?.userPreferred }}<small>{{ voices[0].languageV2 }}</small></span>
          <img :src="imageSrc(voices[0].image?.medium, 'avatar', voices[0].name?.userPreferred)" alt="" loading="lazy"
               @error="setFallbackImage($event, 'avatar', voices[0].name?.userPreferred)">
        </router-link>
      </div>
      <details v-if="voices.length > 1 && (section === 'characters' || !character.node?.profilePath)" class="alternates">
        <summary>{{ voices.length - 1 }} more {{ voices.length === 2 ? 'voice' : 'voices' }}</summary>
        <router-link v-for="actor in voices.slice(1)" :key="actor.id" class="voice-actor" :to="actor.profilePath">
          <img :src="imageSrc(actor.image?.medium, 'avatar', actor.name?.userPreferred)" :alt="actor.name?.userPreferred" loading="lazy" @error="setFallbackImage($event, 'avatar', actor.name?.userPreferred)">
          <span>{{ actor.name?.userPreferred }}<small>{{ actor.languageV2 }}</small></span>
        </router-link>
      </details>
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
    credits() {
      return (this.characterSlice ?? []).map(character => ({character, voices:this.voicesFor(character)}))
    },
    characterSlice() {
      return this.section === 'characters' ? this.characters : this.characters?.slice(0, 6)
    },
    languages() { return [...new Set((this.characters ?? []).flatMap(character => (character.voiceActors ?? []).map(actor => actor.languageV2).filter(Boolean)))].sort() },
  },
  methods: {
    voicesFor(character) {
      const language = this.section==='characters' && this.languages.includes(this.voiceLanguage) ? this.voiceLanguage : ''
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
.character-cards {
  display:grid;
  grid-template-columns:repeat(auto-fit,minmax(min(100%,23rem),1fr));
  gap:1rem;
  align-items:start;
}
.character-card {
  display:grid;
  grid-template-columns:4rem minmax(0,1fr) minmax(0,1fr);
  grid-template-areas:"img title actor" "img role actor" "more more more";
  background:var(--clr-secondary-800-5);
  border-radius:var(--radius);
  overflow:hidden;
  overflow-wrap:anywhere;
  column-gap:.75rem;
}
.character-card:not(:has(.voice-actors)) { grid-template-areas:"img title title" "img role role" "more more more"; }
.image-link {grid-area:img}
.character-card img {display:block; width:4rem; height:6rem; object-fit:cover; flex:none}
.title {grid-area:title; padding-top:.7rem}
.title h3 {margin:0; font-size:1rem}
.role {grid-area:role; align-self:end; margin:0; padding-bottom:.7rem; font-size:var(--txt-small)}
.voice-actors {grid-area:actor}
.voice-actor {display:flex; align-items:center; justify-content:end; gap:.65rem; text-align:right; font-size:.9rem}
.voice-actor small {display:block; margin-top:.4rem}
.alternates {max-height:14rem;overflow-y:auto;grid-area:more; border-top:1px solid var(--clr-border);font-size:var(--txt-small)}
summary {cursor:pointer;padding:.5rem .8rem;text-align:right}
.alternates .voice-actor {justify-content:start;text-align:left;padding:.4rem .8rem}
.alternates img {width:2.25rem;height:3rem;border-radius:var(--radius-xs)}
</style>
