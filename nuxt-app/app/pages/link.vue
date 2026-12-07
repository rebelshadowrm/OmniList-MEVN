<template><ClientOnly><CompanionLink /></ClientOnly></template>

<script setup lang="ts">
import CompanionLink from '@omni/shared/views/CompanionLink.vue'

definePageMeta({name: 'CompanionLink'})
useHead({meta: [{name: 'referrer', content: 'no-referrer'}]})
</script>
