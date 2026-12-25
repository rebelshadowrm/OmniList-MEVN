<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { action, type Media, useLibrary } from "./library";
import { scheduleCover } from "./coverQueue";
import { displayName } from "./workFamilies";
const db = useLibrary();
const props = defineProps<{ game: Media; siblings?: Media[]; landscape?: boolean }>();
const image = ref<string | null>(null);
const source = ref<string | null>(null);
const credit = ref("");
const emit = defineEmits<{ attribution: [string] }>();
type Artwork = { data: string | null; source: string | null; via?: string; refresh?: boolean };
const labels: Record<string, string> = {
  chosen: "Your artwork", f95: "F95 listing", package: "Game files",
  package_title_screen: "Game files · Title screen", archived_title_screen: "Game archive · Title screen",
  package_cover: "Game files · Cover", archived_cover: "Game archive · Cover",
};
function display(art?: Artwork, sibling?: Media) {
  const via = art?.via;
  image.value = art?.data || null;
  source.value = image.value && art?.source || null;
  credit.value = source.value === "omnilist"
    ? "OmniList" + (via ? " · " + (labels[via] || via) : "")
    : labels[via || ""] || labels[source.value || ""] || "";
  if (sibling && image.value) credit.value = displayName(sibling) + " · " + credit.value;
  emit("attribution", credit.value);
}
let fallback: (() => void) | undefined;
// Only collapsed cards supply siblings. Always finish trying the current
// entry's local IDs before borrowing an already cached related image.
const candidates = computed(() => [
  props.game, ...(props.siblings || []).filter(g => g.id !== props.game.id),
].filter(game => game.artwork || game.installed || game.accountEntity || game.accountThreads?.length ||
  game.accountProviders?.includes("F95") || game.providers.some(p => p.provider.toLowerCase() === "f95"))
  .map(game => {
    const ids = game.localMediaIds?.length ? game.localMediaIds : [game.id];
    const media = game.artworkMedia ? [game.artworkMedia, ...ids.filter(id => id !== game.artworkMedia)] : ids;
    const keys = [...(game.accountThreads || []), game.accountEntity,
      ...game.providers.filter(p => p.provider.toLowerCase() === "f95").map(p => p.id),
      game.identity?.confirmed && game.identity.id].filter((id): id is string => !!id);
    return {game, media, keys, sibling: game.id !== props.game.id};
  }));
const imageKey = computed(() => JSON.stringify([props.game.id, candidates.value.map(({game,media,keys}) =>
  [media, keys, game.active, game.version, game.identity?.id, game.artwork])]));
const revisions = computed(() => JSON.stringify(candidates.value.map(({keys}) =>
  keys.length ? keys.map(id => db.coverUpdates[id] || 0) : db.coverRevision)));

function unreadable() {
  display();
  fallback?.();
}

watch(
  [() => props.game, imageKey, revisions, () => db.accountGeneration],
  ([, key, , generation], [, previous, , oldGeneration], onCleanup) => {
    let current = true;
    let attempt = 0;
    let cancel: (() => void) | undefined;
    let afterPaint: (() => void) | undefined;
    onCleanup(() => {
      current = false;
      cancel?.();
      afterPaint?.();
      fallback = undefined;
    });
    if (key !== previous || generation !== oldGeneration) display();
    const queue = candidates.value.flatMap(({game, media, sibling}) => media.map(id => ({game,id,sibling})));
    if (!queue.length) return;
    const load = (mode: "preview" | "normal" | "package", start = 0) => {
      const request = ++attempt;
      const valid = () => current && request === attempt && db.accountGeneration === generation;
      cancel?.();
      afterPaint?.();
      // The preview is cache-only. Package extraction can wait until after first paint.
      if (mode !== "preview" && db.backgroundReady === false) {
        afterPaint = watch(() => db.backgroundReady, ready => {
          if (ready && valid()) load(mode,start);
        });
        return;
      }
      cancel = scheduleCover(async () => {
        let refresh = false;
        for (let index=start; index<queue.length && valid(); index++) {
          const {game,id,sibling} = queue[index];
          // Never extract an image from another installation for this card.
          if (mode === "normal" && sibling) break;
          const pick = sibling || (mode === "package" && index !== start) ? "preview" : mode;
          try {
            const art = await action<Artwork>("artwork_data", {media:id, with_source:true, mode:pick});
            if (!valid()) return;
            if (!sibling && pick === "preview") refresh ||= !!art.refresh;
            if (!art.data) continue;
            display(art, sibling ? game : undefined);
            fallback = () => {
              fallback = undefined;
              if (!sibling && pick !== "package" && (art.source === "f95" || art.source === "omnilist"))
                load("package",index);
              else if (index + 1 < queue.length) load("preview",index+1);
            };
            break;
          } catch {
            // A transient read failure should keep the last valid image.
            if (image.value) return;
          }
        }
        if (mode === "preview" && refresh && valid()) load("normal",start);
      }, mode === "normal");
    };
    load("preview");
  },
  { immediate: true },
);
</script>
<template>
  <div
    class="cover"
    :title="credit || undefined"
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
    <img v-if="image" :src="image" :class="{ 'f95-cover': source === 'f95', 'page-cover': source === 'omnilist' }"
      alt="" draggable="false" @error="unreadable" />
    <span v-else aria-hidden="true">{{
      displayName(game)
        .split(/\s+/)
        .slice(0, 2)
        .map((s) => s[0])
        .join("")
        .toUpperCase()
    }}</span>
    <img v-if="landscape && image" class="cover-backdrop" :src="image"
      alt="" aria-hidden="true" draggable="false" />
  </div>
</template>
