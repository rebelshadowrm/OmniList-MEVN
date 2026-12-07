<template>
  <ClientOnly><GameBrowse /></ClientOnly>
</template>
<script setup lang="ts">
import GameBrowse from '@omni/shared/views/GameBrowse.vue'
definePageMeta({ name: 'GameBrowse' })
</script>
