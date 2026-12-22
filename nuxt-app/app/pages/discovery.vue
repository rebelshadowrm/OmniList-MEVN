<template><ClientOnly><Discovery /></ClientOnly></template>
<script setup lang="ts">
import Discovery from '@omni/shared/views/Discovery.vue'
definePageMeta({name: 'Discovery', middleware: 'auth'})
</script>
