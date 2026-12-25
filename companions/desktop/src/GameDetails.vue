<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { action, f95Reasons, useLibrary, type Entry, type Media } from "./library";

const props = defineProps<{ game: Media; copy?: Entry; thread?: string }>();
const emit = defineEmits<{review:[]}>();
const db = useLibrary();
const work = computed(() => props.thread && props.copy?.f95Work?.id === props.thread
  ? props.copy.f95Work : undefined);
const file = computed(() => props.copy?.details.fileIdentity);
const catalog = computed(() => props.game.catalog?.metadata);
const links = computed(() => props.game.providers.map(p => p.provider + " #" + p.id));
const reason = computed(() => {
  if (!props.copy?.available || props.copy.embeddedIn) return "";
  if (props.game.identity?.state === "conflict" || (!props.thread && props.copy.f95Reason === "recorded_link"))
    return "Multiple F95 references need review";
  return f95Reasons[props.copy.f95Reason ?? ""] || "";
});
async function openCandidate(id: string) {
  try { await invoke("f95_open_thread", { id }); }
  catch (error) { db.message = String(error); }
}
const creator = ref("");
const description = ref("");
const baseline = ref({creator:"",description:""});
const dirty = computed(() => creator.value !== baseline.value.creator ||
  description.value !== baseline.value.description);
function reset() {
  creator.value = props.game.localDraft?.creator ?? "";
  description.value = props.game.localDraft?.description ?? "";
  baseline.value = {creator:creator.value,description:description.value};
}
watch(() => [props.game.localDraft?.creator, props.game.localDraft?.description] as const,
  ([credit, text], previous) => {
    if (!previous || (!dirty.value && (previous[0] !== credit || previous[1] !== text))) reset();
  }, { immediate: true });
function save() {
  const draft = {creator:creator.value,description:description.value};
  db.run(async () => {
    await action("game_draft", { media: props.game.id, ...draft });
    baseline.value = draft;
    return "Local details saved.";
  });
}
</script>

<template>
  <section class="panel game-details" aria-label="Game details" :data-unsaved-edit="dirty || undefined">
    <h2>{{ catalog ? "OmniList catalog" : "Installation details" }}</h2>
    <p v-if="catalog"><strong>{{ catalog.title.userPreferred }}</strong></p>
    <p v-if="links.length">{{ links.join(" · ") }}</p>
    <p v-if="work"><strong>F95 #{{ work.id }}</strong> · {{ work.title }}<template v-if="work.creator"> · {{ work.creator }}</template></p>
    <p v-if="file?.title || file?.creator"><strong>Game files</strong> · {{ [file.title, file.creator].filter(Boolean).join(" · ") }}
      <small v-if="file.source"> ({{ file.source }})</small>
    </p>
    <p v-if="reason"><strong>F95 for this copy</strong> · {{ reason }}</p>
    <small v-if="thread">This work ID is associated. Release compatibility depends on the edition and version.</small>
    <button v-else-if="copy?.available" @click="emit('review')">Review F95 match</button>
    <details v-if="copy?.f95Candidates?.length">
      <summary>{{ copy.f95Candidates.length }} {{ copy.f95Reference ? 'F95 listings to compare' : 'saved search results' }}{{ copy.f95Limited ? ' · Search limited' : '' }}</summary>
      <small>Review the developer and edition before confirming an ID. Search results alone do not establish a match.</small>
      <p v-for="result in copy.f95Candidates" :key="result.id">
        <button class="text" @click="openCandidate(result.id)">F95 #{{ result.id }} ↗</button> · {{ result.title }} · {{ result.creator }}
        <template v-if="result.listedVersion"> · {{ result.listedVersion }}</template>
        <br v-if="result.clues?.length"><small v-if="result.clues?.length">{{ result.clues.join(" · ") }}</small>
      </p>
    </details>
    <p v-if="catalog?.description" class="synopsis">{{ catalog.description }}</p>
    <p v-if="game.localDraft?.creator"><strong>Local creator</strong> · {{ game.localDraft.creator }}</p>
    <p v-if="game.localDraft?.description" class="synopsis"><strong>Local description</strong><br>{{ game.localDraft.description }}</p>
    <details>
      <summary>{{ game.localDraft ? "Edit local details" : "Add local details" }}</summary>
      <form @submit.prevent="save">
        <small>Saved only in this profile. These details stay separate from search results and survive later links. Clear both fields to remove them.</small>
        <label>Creator<input v-model="creator" aria-label="Local creator" maxlength="240"></label>
        <label>Description<textarea v-model="description" aria-label="Local description" rows="4" maxlength="4000"></textarea></label>
        <div><button :disabled="!dirty || db.busy">Save local details</button>
          <button type="button" class="quiet" :disabled="!dirty || db.busy" @click="reset">Reset</button></div>
      </form>
    </details>
  </section>
</template>

<style scoped>
.game-details { overflow-wrap: anywhere; }
.game-details p { margin: .45rem 0; }
.synopsis { white-space: pre-wrap; max-width: 80ch; }
details { margin-top: .8rem; }
form, label { display: grid; gap: .45rem; min-width: 0; }
form { max-width: 72ch; margin-top: .7rem; gap: .8rem; }
textarea, input { width: 100%; min-width: 0; }
textarea { resize: vertical; font: inherit; }
</style>
