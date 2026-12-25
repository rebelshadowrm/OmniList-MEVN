<script setup lang="ts">
import { ref } from "vue";
import { action, useLibrary } from "./library";

const props = defineProps<{ media: string }>();
const emit = defineEmits<{ changed: [] }>();
const db = useLibrary();
type Version = { value: string } | null;
type VerifiedRecord = {
  revision: number;
  tracking: {
    rating: number | null;
    status: string;
    notes: string | null;
    progress: number | null;
    installedVersion: Version;
    lastPlayedVersion: Version;
  };
  events: { eventKey: string; occurredAt: string; kind: string; version?: Version }[];
};
const verified = ref<VerifiedRecord>();
function readAccountHistory() {
  const generation = db.accountGeneration;
  db.run(async () => {
    verified.value = undefined;
    const record = await action<VerifiedRecord>("desktop_archive_record", { media: props.media });
    if (generation === db.accountGeneration) verified.value = record;
    return "";
  });
}
const historyReview = ref<{
  review: string;
  revision: number;
  accountTitle: string;
  current: { rating: number | null; status: string | null; playedVersion: string | null; following: boolean | null };
  fields: { field: string; local: string | number | boolean; account: string | number | boolean | null; selectable: boolean }[];
  ratingSources: { grade: string; source: string | null }[];
}>();
const historyFields = ref<string[]>([]);
const historyLabels: Record<string, string> = {
  rating: "Rating", status: "Play state", lastPlayedVersion: "Played-through release", following: "Follow releases",
  history: "Recorded play history",
};
const historyStates: Record<string, string> = {
  unstarted: "Plan to play", planning: "Plan to play", playing: "In progress", in_progress: "In progress",
  caught_up: "Caught up", "caught-up": "Caught up", completed: "Completed", dropped: "Dropped", on_hold: "On hold", "on-hold": "On hold",
};
function historyValue(value: string | number | boolean | null) {
  if (value === null) return "No value";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return String(value);
}
function historyStatus(value: string | number | boolean | null) {
  return historyStates[String(value)] ?? historyValue(value);
}
async function load() {
  historyReview.value = undefined;
  historyFields.value = [];
  historyReview.value = await action("desktop_history_review", { media: props.media });
}
function reviewLocalHistory() {
  db.run(async () => {
    await load();
    return "";
  });
}
function copyLocalHistory() {
  const review = historyReview.value?.review;
  if (!review || !historyFields.value.length) return;
  const generation = db.accountGeneration;
  db.run(async () => {
    verified.value = undefined;
    try {
      db.message = "Saving the selected values locally, then checking Website history…";
      await action("desktop_history_apply", { media: props.media, review, fields: historyFields.value });
    } catch (error) {
      if (generation !== db.accountGeneration) return "";
      await load();
      emit("changed");
      return String(error) + " Current account values loaded. Select fields again to retry.";
    }
    historyFields.value = [];
    historyReview.value = undefined;
    emit("changed");
    return "Selected history verified in your OmniList account.";
  });
}
</script>

<template>
  <button :disabled="db.busy || db.syncing" @click="readAccountHistory">Verify Website history</button>
  <div v-if="verified" class="panel">
    <h3>Website history · Revision {{ verified.revision }}</h3>
    <p>{{ historyStatus(verified.tracking.status) }} · Rating {{ historyValue(verified.tracking.rating) }}
      · Progress {{ historyValue(verified.tracking.progress) }}</p>
    <p>Account installation {{ verified.tracking.installedVersion?.value || "unknown" }}
      · Played version {{ verified.tracking.lastPlayedVersion?.value || "unknown" }}</p>
    <details v-if="verified.tracking.notes">
      <summary>Private notes</summary>
      <p>{{ verified.tracking.notes }}</p>
    </details>
    <details v-if="verified.events.length">
        <summary>{{ verified.events.length }} verified {{ verified.events.length === 1 ? "event" : "events" }}</summary>
      <p v-for="event in verified.events" :key="event.eventKey">
        {{ event.occurredAt }} · {{ event.kind }} {{ event.version?.value || "" }}
      </p>
    </details>
    <p v-else>No play events recorded on the Website.</p>
    <button @click="verified = undefined">Hide account history</button>
  </div>
  <button :disabled="db.busy || db.syncing" @click="reviewLocalHistory">Review local history</button>
  <form v-if="historyReview" class="settings-form" @submit.prevent="copyLocalHistory">
    <p>Account {{ historyReview.accountTitle }} &middot; Revision {{ historyReview.revision }}</p>
    <small>Rating {{ historyValue(historyReview.current.rating) }} &middot; {{ historyStatus(historyReview.current.status) }}
      &middot; Played {{ historyValue(historyReview.current.playedVersion) }} &middot; Following {{ historyValue(historyReview.current.following) }}</small>
    <p>Only checked fields are copied. Notes, saves, paths, grade suggestions and inferred play stay local.</p>
    <p v-if="!historyReview.fields.length">No differing local values to copy.</p>
    <label v-for="item in historyReview.fields" :key="item.field">
      <span>{{ historyLabels[item.field] }}</span>
      <span>Local {{ item.field === 'status' ? historyStatus(item.local) : historyValue(item.local) }} · Account {{ item.field === 'status' ? historyStatus(item.account) : historyValue(item.account) }}</span>
      <span v-if="item.field === 'rating' && historyReview.ratingSources.length">
        Folder grade evidence {{ historyReview.ratingSources.map((r) => r.grade).join(', ') }}
      </span>
      <span v-if="item.selectable"><input v-model="historyFields" type="checkbox" :value="item.field" /> Copy this local value</span>
      <span v-else>Kept on this device. Account support is unavailable for this value.</span>
    </label>
    <button v-if="historyReview.fields.some((item) => item.selectable)" type="submit" :disabled="db.busy || db.syncing || !historyFields.length">Copy selected history</button>
  </form>
</template>
