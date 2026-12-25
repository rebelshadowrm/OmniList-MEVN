<script setup lang="ts">
import { computed } from "vue";
import { action, deferredRelease, useLibrary, type Media } from "./library";

const props = defineProps<{ game: Media }>();
const db = useLibrary();
const reminder = computed(() => deferredRelease(props.game));
function change(mode: string) {
  const media = props.game.id;
  const version = props.game.updateEvidence?.publishedVersion;
  if (!version) return;
  db.run(async () => {
    await action("release_reminder", { media, version, mode });
    return mode === "restore" ? "Release restored to Updates." : "Release moved to Later on this device.";
  });
}
</script>

<template>
  <div v-if="game.releaseState === 'newer'" class="toolbar" :aria-label="'Reminder for ' + game.title">
    <template v-if="reminder">
      <small>{{ reminder.resumeAt ? 'Snoozed until ' + new Date(reminder.resumeAt * 1000).toLocaleString() : 'Skipped ' + reminder.version }}</small>
      <button :disabled="db.busy" @click="change('restore')">Show in Updates</button>
    </template>
    <template v-else>
      <select aria-label="Remind me later" :disabled="db.busy" @change="change(($event.target as HTMLSelectElement).value); ($event.target as HTMLSelectElement).value = ''">
        <option value="" disabled selected>Remind me later</option>
        <option value="tomorrow">In one day</option>
        <option value="week">In one week</option>
      </select>
      <button :disabled="db.busy" @click="change('skip')">Skip {{ game.updateEvidence?.publishedVersion }}</button>
    </template>
  </div>
</template>
