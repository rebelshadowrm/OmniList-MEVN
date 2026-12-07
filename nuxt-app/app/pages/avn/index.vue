<template>
  <ClientOnly><GameBrowse classification="AVN" /></ClientOnly>
</template>
<script setup lang="ts">
import GameBrowse from '@omni/shared/views/GameBrowse.vue'
definePageMeta({ name: 'AvnBrowse' })
</script>
