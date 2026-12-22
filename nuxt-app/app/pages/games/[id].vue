<template>
  <ClientOnly><Game /></ClientOnly>
</template>
<script setup lang="ts">
import Game from '@omni/shared/views/Game.vue'
definePageMeta({ name: 'Game' })
</script>
