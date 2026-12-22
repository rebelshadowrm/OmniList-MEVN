<template>
  <ClientOnly>
    <SavedWork :id="id" />
  </ClientOnly>
</template>

<script setup lang="ts">
import SavedWork from '@omni/shared/views/ReadingEdition.vue'

const route = useRoute()
const id = computed(() => `${route.params.id ?? ''}`)

definePageMeta({
  name: 'SavedWork',
})
</script>
