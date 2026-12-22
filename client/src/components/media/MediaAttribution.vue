<template>
  <small v-if="credits.length" class="media-attribution" aria-label="Data attribution">
    <span>Data:</span>
    <template v-for="credit in credits" :key="credit.provider">
      <a v-if="linked && credit.url" :href="credit.url" target="_blank" rel="noopener noreferrer">{{ credit.name }}</a>
      <span v-else>{{ credit.name }}</span>
    </template>
  </small>
</template>

<script>
import {mediaAttributions} from '../../utils/mediaAttribution.js'
export default {
  name: 'MediaAttribution',
  props: {media: {type: Object, default: () => ({})}, linked: {type: Boolean, default: true}},
  computed: {credits() { return mediaAttributions(this.media) }},
}
</script>

<style scoped>
.media-attribution { display: flex; flex-wrap: wrap; align-items: baseline; gap: .25rem .45rem; font-size: .75rem; line-height: 1.4; font-weight: 400; }
a { color: inherit; text-decoration: underline; text-underline-offset: .15em; }
</style>
