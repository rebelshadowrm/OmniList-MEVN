<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { action, lastPart, useLibrary, type Media, type Entry } from "./library";
import { displayName, sharedF95Pages } from "./workFamilies";

const props = defineProps<{game: Media; copy?: Entry; attribution?: string}>();
const db = useLibrary();
const evidence = computed(() => props.game.identity);
const shared = computed(() => sharedF95Pages(db.media).has(props.game.id));
const name = ref(displayName(props.game));
const savedName = ref(name.value);
const dirty = computed(() => name.value !== savedName.value);
const saving = ref(false);
const error = ref("");
const source = {
  user: "Your local title", page: "OmniList page", catalog: "OmniList catalog",
  pending: "OmniList page awaiting details", f95: "Confirmed F95 work",
  suggestion: "F95 title suggestion", local: "Local library",
};
const relation = {
  none: "No F95 ID selected", conflict: "Conflicting IDs need review", page: "Associated on OmniList",
  confirmed: "Identified locally", suggestion: "Suggestion awaiting confirmation",
};
watch(() => displayName(props.game), value => {
  if (!dirty.value) name.value = savedName.value = value;
});
async function chooseTitle(title: string | null) {
  const media = evidence.value?.titleOwner || props.game.id;
  const owner = db.accountGeneration;
  const ids = props.game.localMediaIds ?? [props.game.id];
  saving.value = true;
  error.value = "";
  try {
    await action("library_title",{media,title});
    if (owner !== db.accountGeneration) return;
    await db.refresh(false,ids);
    if (owner === db.accountGeneration) name.value = savedName.value = displayName(props.game);
  } catch (problem) {
    if (owner === db.accountGeneration) error.value = String(problem);
  } finally { saving.value = false; }
}
</script>
<template>
  <section v-if="evidence" class="panel work-evidence" :data-unsaved-edit="dirty || saving || undefined" aria-label="Page and source evidence">
    <h2>Page and sources</h2>
    <p v-if="shared">Another OmniList page has the same local F95 ID. Desktop keeps each page’s progress separate and pauses automatic source changes for these entries.</p>
    <dl>
      <dt>OmniList</dt>
      <dd>{{ !game.accountTracked ? 'No current account binding' : game.accountNeedsDetails ? 'On My List · page needs details' : 'On My List · page has required details' }}
        <template v-if="game.accountProviders?.length"> · Verified {{ game.accountProviders.join(' and ') }}</template>
      </dd>
      <dt>F95</dt>
      <dd>{{ relation[evidence.state] }}<template v-if="evidence.id"> · #{{ evidence.id }}</template>
        <template v-if="evidence.title"> · {{ evidence.title }}</template><template v-if="evidence.creator"> · {{ evidence.creator }}</template></dd>
      <dt>Display title</dt><dd>{{ source[evidence.titleSource] }}<template v-if="game.displayTitle"> · Saved as {{ game.title }}</template></dd>
      <dt>Thumbnail</dt><dd>{{ attribution || "No preview loaded" }}</dd>
      <dt>Provider details</dt><dd>{{ evidence.metadataFrom?.join(" · ") || "No descriptive provider data cached on this device" }}</dd>
      <template v-if="copy">
        <dt>Game files</dt><dd>{{ copy.detectedTitle }}<template v-if="copy.details.titleSource"> · {{ copy.details.titleSource }}</template>
          <template v-if="copy.launcher"> · {{ lastPart(copy.launcher) }}</template></dd>
        <dt>Installed</dt><dd>{{ copy.version || "Unknown version" }} · {{ copy.details.versionConfidence === "manual" ? "Your override" : copy.details.versionSource || "No version evidence" }}</dd>
      </template>
      <dt>Save evidence</dt><dd>{{ game.savePlayed ? 'Recorded save slots' : game.savesFound ? 'Save or persistence data' : 'No recorded save evidence' }}</dd>
      <template v-if="evidence.listedVersion">
        <dt>F95 listing</dt><dd>{{ evidence.listedVersion }} · Saved catalog result</dd>
      </template>
      <dt>Release</dt>
      <dd>
        <template v-if="evidence.release">{{ evidence.release.version }} · OmniList via F95 · {{ evidence.release.stale ? 'Stale' : 'Checked' }} {{ new Date(evidence.release.checkedAt).toLocaleDateString() }}</template>
        <template v-else-if="game.updateEvidence?.publishedVersion">{{ game.updateEvidence.publishedVersion }}</template>
        <template v-else>No publication verified for comparison</template>
        <small v-if="game.updateEvidence?.comparisonReason && game.updateEvidence.comparisonReason !== 'No published version recorded'">{{ game.updateEvidence.comparisonReason }}</small>
      </dd>
    </dl>
    <details>
      <summary>Choose a local display title</summary>
      <form @submit.prevent="chooseTitle(name.trim())">
        <input aria-label="Display title on this device" v-model="name" :disabled="saving" maxlength="240">
        <button :disabled="saving || !name.trim()">Save title</button>
        <button v-if="dirty" type="button" :disabled="saving" class="quiet" @click="name=savedName">Discard edits</button>
        <button v-if="evidence.titleSource === 'user'" type="button" :disabled="saving" @click="chooseTitle(null)">Use automatic title</button>
      </form>
      <small>Original aliases, release labels and the shared page stay unchanged.</small>
    </details>
    <p v-if="error" role="alert">{{ error }}</p>
  </section>
</template>
<style scoped>
h2 { margin: 0; }
dl { display: grid; grid-template-columns: minmax(6rem, max-content) minmax(0,1fr); gap: .45rem 1rem; }
dt { font-weight: 600; }
dd { margin: 0; overflow-wrap: anywhere; }
dd small { display: block; }
form { display: flex; flex-wrap: wrap; gap: .5rem; margin: .7rem 0; }
form input { min-width: 0; flex: 1 1 15rem; }
</style>
