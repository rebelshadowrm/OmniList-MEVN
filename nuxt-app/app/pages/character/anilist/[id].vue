<template><ClientOnly><CreditProfile provider="anilist" kind="character" :id="String(route.params.id)" /></ClientOnly></template>
<script setup lang="ts">
import CreditProfile from '@omni/shared/views/CreditProfile.vue'
const route = useRoute()
definePageMeta({name: 'CharacterProfile'})
</script>
