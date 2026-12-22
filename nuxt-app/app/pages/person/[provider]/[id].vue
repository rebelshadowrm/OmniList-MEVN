<template><ClientOnly><CreditProfile :provider="String(route.params.provider)" kind="person" :id="String(route.params.id)" /></ClientOnly></template>
<script setup lang="ts">
import CreditProfile from '@omni/shared/views/CreditProfile.vue'
const route = useRoute()
definePageMeta({name: 'PersonProfile'})
</script>
