<template><ClientOnly><PrivateLibrary /></ClientOnly></template>
<script setup lang="ts">
import PrivateLibrary from '@omni/shared/views/PrivateLibrary.vue'
definePageMeta({name: 'PrivateGames', path: '/discovery/games/:thread?'})
</script>
