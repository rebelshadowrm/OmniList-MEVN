<template>
  <ClientOnly>
    <AccountLibrary />
  </ClientOnly>
</template>

<script setup lang="ts">
import AccountLibrary from '@omni/shared/views/AccountLibrary.vue'
definePageMeta({name: 'AccountLibrary'})
</script>
