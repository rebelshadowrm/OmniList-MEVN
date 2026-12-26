<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { action, type Media, useLibrary } from "./library";

type Candidate = {
  id:string; title:string; developer:string; releaseDate?:string|null; reason:string; approval?:string|null;
};
type Comparison = {
  supported:boolean; title:string; developer?:string|null; candidates:Candidate[]; more:boolean; reason?:string;
};
type Result = { promoted:number; held:number; retryAt?:number };
const props = defineProps<{game:Media; disabled?:boolean}>();
const db = useLibrary();
const comparison = shallowRef<Comparison>();
const selected = shallowRef<Candidate>();
const manualId = ref("");
const comparedId = ref<string>();
const phase = ref<"ready"|"comparing"|"saving">("ready");
const message = ref("");
const busy = computed(() => props.disabled || !db.account || !db.accountGeneration || db.busy ||
  db.syncing || db.linking || db.pairingF95 || db.scanning || db.updatePending || phase.value !== "ready");
const context = computed(() => {
  const g = props.game;
  return JSON.stringify([db.accountGeneration, g.id, g.accountEntity, g.accountTracking, g.accountRevision,
    g.title, g.installations, g.active, g.version, g.accountProviders, g.identity?.id, db.updatePending]);
});
let ticket = 0;
function reset() {
  ++ticket;
  comparison.value = selected.value = undefined;
  message.value = "";
  phase.value = "ready";
}
watch(context,() => { reset(); manualId.value = ""; comparedId.value = undefined; },{flush:"sync"});
onBeforeUnmount(reset);
const validId = (id:string) => /^v[1-9]\d{0,11}$/.test(id);
function writable(row:Candidate) {
  return comparison.value?.supported && validId(row.id) && /^[a-f0-9]{64}$/.test(row.approval ?? "");
}
async function compare(id?:string) {
  if (busy.value) return;
  reset();
  comparedId.value = id;
  const request = ticket;
  phase.value = "comparing";
  try {
    const data = await action<Comparison>("desktop_page_review", { mode:"vndb", media:props.game.id, ...(id && {vndbId:id}) });
    if (request === ticket) comparison.value = data;
  } catch {
    if (request === ticket) message.value = "Couldn’t load VNDB matches. Try again when you’re connected.";
  } finally {
    if (request === ticket) phase.value = "ready";
  }
}
async function openWork(id:string) {
  if (!validId(id) || busy.value) return;
  const request = ticket;
  try { await invoke("vndb_open_work",{id}); }
  catch { if (request === ticket) message.value = "Couldn’t open VNDB in the default browser."; }
}
async function save() {
  const row = selected.value;
  if (busy.value || !row || !writable(row) || !comparison.value?.candidates.includes(row)) return;
  const request = ticket, generation = db.accountGeneration;
  const media = props.game.id, ids = props.game.localMediaIds || [media];
  phase.value = "saving";
  db.busy = true;
  message.value = "";
  try {
    const result = await action<Result>("desktop_page_review", {
      mode:"choose-vndb", media, approval:row.approval, ...(comparedId.value && {vndbId:comparedId.value}),
    });
    if (request !== ticket) return;
    selected.value = comparison.value = undefined;
    if (!result.promoted) {
      message.value = result.retryAt && result.retryAt * 1000 > Date.now()
        ? "No changes saved. Compare again after " + new Date(result.retryAt * 1000).toLocaleString() + "."
        : "This match needs another look. Compare again to check the current page and sources.";
      return;
    }
    db.message = "Added VNDB " + row.id + " to this page. Undo in Library tools → Check and link safe matches → Recent page updates.";
    message.value = db.message;
    try { await db.refresh(false,ids); }
    catch {
      if (request === ticket) db.message = message.value = "VNDB saved. Refresh Desktop to see the updated page. You can undo it in Library tools.";
    }
  } catch {
    if (request === ticket) {
      comparison.value = selected.value = undefined;
      message.value = "Couldn’t verify this update. Check the page and compare again before retrying.";
    }
  } finally {
    if (generation === db.accountGeneration) db.busy = false;
    if (request === ticket) phase.value = "ready";
  }
}
</script>
<template>
  <div class="vndb-review" :aria-busy="phase !== 'ready'" :data-unsaved-edit="phase === 'saving' || undefined">
    <button type="button" :disabled="busy" @click="compare()">
      {{ phase === 'comparing' ? 'Checking VNDB…' : comparison ? 'Compare again' : 'Compare VNDB' }}
    </button>
    <small v-if="busy && phase === 'ready'">
      {{ db.updatePending ? 'Desktop is preparing to restart.' : !db.accountGeneration ? 'Sign in to compare VNDB.' : 'Wait for the current library task to finish.' }}
    </small>
    <details>
      <summary>Link by VNDB ID</summary>
      <form @submit.prevent="validId(manualId) && compare(manualId)">
        <label>Look up a VNDB ID <input v-model.trim="manualId" placeholder="v1234" maxlength="13"
          :disabled="busy" @input="reset" /></label>
        <button type="submit" :disabled="busy || !validId(manualId)">Look up ID</button>
      </form>
    </details>
    <template v-if="comparison">
      <p>Compare with <strong>{{ comparison.title }}</strong><template v-if="comparison.developer"> · {{ comparison.developer }}</template></p>
      <p v-if="comparison.reason || !comparison.supported">
        {{ comparison.reason || 'Compare only. This Website cannot attach VNDB matches yet.' }}
      </p>
      <p v-if="!comparison.candidates.length && comparison.supported && !comparison.reason">No VNDB matches found for this title.</p>
      <p v-if="comparedId && comparison.candidates.length">Showing the record for {{ comparedId }}. Check the edition before linking.</p>
      <ul v-if="comparison.candidates.length">
        <li v-for="row in comparison.candidates" :key="row.id">
          <div>
            <strong>{{ row.title }}</strong> · {{ row.developer || 'Developer unknown' }}
            <template v-if="row.releaseDate"> · {{ row.releaseDate }}</template>
          </div>
          <small>{{ row.reason }}</small>
          <button type="button" class="quiet" :disabled="busy || !validId(row.id)" @click="openWork(row.id)">VNDB {{ row.id }} ↗</button>
          <button v-if="writable(row)" type="button" :disabled="busy" :aria-pressed="selected === row"
            :aria-label="'Choose ' + row.title + ' ' + row.id" @click="selected = row">Choose this match</button>
          <small v-else>Compare only. {{ comparison.supported ? 'The page or source needs review.' : 'Saving is unavailable.' }}</small>
        </li>
      </ul>
      <small v-if="comparison.more">VNDB has more results. Check the title and edition carefully.</small>
      <div v-if="selected" class="confirmation">
        <p>Add <strong>{{ selected.title }}</strong> (VNDB {{ selected.id }}) to the public OmniList page
          <strong>{{ comparison.title }}</strong> ({{ game.accountEntity }})?
          Its ID and address stay the same. Your rating and progress are preserved.</p>
        <button type="button" class="primary" :disabled="busy" @click="save">{{ phase === 'saving' ? 'Saving…' : 'Confirm VNDB match' }}</button>
        <button type="button" :disabled="phase === 'saving'" @click="selected = undefined">Cancel</button>
      </div>
    </template>
    <p v-if="message" role="status">{{ message }}</p>
  </div>
</template>
<style scoped>
.vndb-review { margin-top:.6rem; overflow-wrap:anywhere; }
ul { list-style:none; padding:0; max-height:34vh; overflow:auto; }
li { padding:.55rem 0; border-top:1px solid var(--line); }
small { display:block; color:var(--muted); }
button { margin:.3rem .35rem 0 0; }
button[aria-pressed=true] { border-color:var(--accent); color:var(--accent); }
</style>
