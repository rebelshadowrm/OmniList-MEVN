<script setup lang="ts">
import { computed } from "vue";
import { lastPart, useLibrary, type Media } from "./library";

const props = defineProps<{ game: Media }>();
const db = useLibrary();
const copies = computed(() => db.entries.filter(copy =>
  copy.media === props.game.id && copy.available && !copy.embeddedIn));
</script>

<template>
  <small v-for="copy in copies" :key="copy.id" :title="copy.path">
    Installed {{ copy.version || "unknown" }} · {{ lastPart(copy.path) }}{{ copy.id === game.active ? " (active)" : "" }}
    · {{ copy.details.versionSource || "No source" }} · {{ copy.details.versionConfidence || "unknown confidence" }}
  </small>
  <small v-if="!copies.length">No available copy</small>
  <small>Played {{ game.playedVersion || "version unknown" }} · {{ game.accountPlayedVersion ? "Account" : game.playedVersion ? "Local record" : "No recorded version" }}
    <template v-if="game.lastPlayed"> · Last local play {{ game.lastPlayed }}</template>
  </small>
  <small v-for="(release, index) in game.published" :key="index">
    Published {{ release.version }} · {{ release.source }} · {{ release.stale ? "Stale" : "Fresh" }}
    <template v-if="game.catalog?.refreshed"> · Cached {{ game.catalog.refreshed }}</template>
  </small>
  <small v-if="game.updateEvidence?.comparisonReason">{{ game.updateEvidence.comparisonReason }}</small>
</template>
