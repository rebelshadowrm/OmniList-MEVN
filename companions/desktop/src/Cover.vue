<script setup lang="ts">
import { ref, watch } from "vue";
import { action, type Media } from "./library";
const props = defineProps<{ game: Media }>();
const image = ref<string | null>(null);
const source = ref<string | null>(null);
watch(
  () => props.game,
  async (game, previous, onCleanup) => {
    let current = true;
    onCleanup(() => { current = false; });
    const eligible = game.artwork || game.installed || game.providers.some(ref => ref.provider.toLowerCase() === "f95");
    if (game.id !== previous?.id || !eligible) image.value = null;
    if (eligible) {
      try {
        const artwork = await action<{ data: string | null; source: string | null }>("artwork_data", {
          media: game.id,
          with_source: true,
        });
        if (current) {
          image.value = artwork.data;
          source.value = artwork.source;
        }
      } catch {
        if (current) image.value = null;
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
    <img v-if="image" :src="image" :class="{ 'f95-cover': source === 'f95' }"
      alt="" draggable="false" @error="image = null" />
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

<style scoped>
.cover img.f95-cover { object-fit: contain; }
</style>
