<template>
  <ClientOnly><GameBrowse classification="VN" /></ClientOnly>
</template>
<script setup lang="ts">
import GameBrowse from '@omni/shared/views/GameBrowse.vue'
definePageMeta({ name: 'VnBrowse' })
</script>
