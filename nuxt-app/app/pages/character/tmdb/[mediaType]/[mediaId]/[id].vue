<template><ClientOnly><CreditProfile provider="tmdb" kind="character" :media-type="String(route.params.mediaType)" :media-id="String(route.params.mediaId)" :id="String(route.params.id)" /></ClientOnly></template>
<script setup lang="ts">
import CreditProfile from '@omni/shared/views/CreditProfile.vue'
const route = useRoute()
definePageMeta({name: 'ScreenCharacterProfile'})
</script>
