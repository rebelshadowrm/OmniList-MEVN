<script setup lang="ts">
import { ref, watch } from "vue";
import { action, type Media } from "./library";
const props = defineProps<{ game: Media }>();
const image = ref<string | null>(null);
let version = 0;
watch(
  () => [props.game.id, props.game.artwork],
  async () => {
    const id = ++version;
    image.value = null;
    if (props.game.artwork) {
      try {
        const data = await action<string | null>("artwork_data", {
          media: props.game.id,
        });
        if (id === version) image.value = data;
      } catch {
        /* fallback */
      }
    }
  },
  { immediate: true },
);
</script>
<template>
  <div
    class="cover"
    :style="{
      '--hue':
        Math.abs(
          [...game.title].reduce(
            (hash, c) => Math.imul(hash, 31) + c.charCodeAt(0),
            0,
          ),
        ) % 360,
    }"
  >
    <img v-if="image" :src="image" alt="" draggable="false" />
    <span v-else aria-hidden="true">{{
      game.title
        .split(/\s+/)
        .slice(0, 2)
        .map((s) => s[0])
        .join("")
        .toUpperCase()
    }}</span>
  </div>
</template>
