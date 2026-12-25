<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { useLibrary } from "./library";

const props = defineProps<{ compact?: boolean; setup?: boolean }>();
const db = useLibrary();
const waiting = ref(false);
watch(() => db.f95RetryAt, (until, _, clear) => {
  const ms = until * 1000 - Date.now();
  waiting.value = ms > 0;
  if (ms > 0) {
    const timeout = window.setTimeout(() => { waiting.value = false; }, ms + 100);
    clear(() => window.clearTimeout(timeout));
  }
}, {immediate:true});
const locked = computed(() => db.linking || db.syncing || db.busy || db.pairingF95 || waiting.value);
const show = computed(() => !props.compact || db.f95Unavailable || db.f95Message ||
  db.pairingF95 || db.needsF95SignIn || db.searchingF95 || db.pauseRequested ||
  (db.linking && db.pendingConfirmations > 0));
const phase = ref("");
const viaBrowser = ref(false);
const searched = ref(0);
const browserStep = computed(() => ["checking_browser","detecting_browser","waiting_for_browser"].includes(phase.value));
async function useApp() {
  try { await invoke("f95_use_app", { generation:db.accountGeneration }); }
  catch (error) { db.message=String(error); }
}
const expected = computed(() => db.f95?.memberId);
const signIn = computed(() => !expected.value || db.needsF95SignIn);
let timer: number | undefined;
watch(() => db.pairingF95 || db.searchingF95, active => {
  window.clearInterval(timer);
  phase.value = "";
  viaBrowser.value = false;
  searched.value = 0;
  if (!active) return;
  const generation = db.accountGeneration;
  timer = window.setInterval(async () => {
    try {
      const current = await invoke<{job?:{state:string; viaBrowser?:boolean; completed?:number}}>("f95_status", { generation });
      if (generation === db.accountGeneration) {
        phase.value = current.job?.state || "";
        viaBrowser.value = !!current.job?.viaBrowser;
        searched.value = current.job?.completed || 0;
      }
    } catch { /* The running operation reports failures. */ }
  }, 700);
}, {immediate:true});
onUnmounted(() => window.clearInterval(timer));
async function manage() {
  try { await invoke("f95_manage_account"); }
  catch (error) { db.message = String(error); }
}
</script>

<template>
  <div v-if="db.account && show" class="connection-note" role="status">
    <template v-if="db.pairingF95 || db.searchingF95">
      <span v-if="phase === 'confirming_member'">Confirm the F95 member shown in Desktop.</span>
      <span v-else-if="phase === 'waiting_for_browser'">Choose whether to use F95 in your default browser.</span>
      <span v-else-if="browserStep">Checking for OmniList Browser…</span>
      <span v-else-if="phase === 'waiting_for_signin'">Finish signing in to F95<template v-if="expected"> as member #{{ expected }}</template> in the OmniList window.</span>
      <span v-else-if="db.pairingF95 || phase === 'checking_session'">Checking your F95 sign-in…</span>
      <span v-else-if="viaBrowser">Searching F95 with OmniList Browser…</span>
      <span v-else>Searching F95 for unidentified games…</span>
      <span v-if="db.searchingF95 && db.pendingSearches">{{ Math.max(0,db.pendingSearches - searched) }} installations left to search</span>
      <button v-if="db.pairingF95 && browserStep" @click="useApp">Sign in here instead</button>
      <button @click="db.pauseF95()">{{ db.pairingF95 ? "Cancel" : "Pause search" }}</button>
    </template>
    <template v-else-if="db.pauseRequested && !db.linking">
      <span>Game linking paused.</span>
      <button :disabled="db.busy || db.syncing" @click="db.linkInstalled(false)">Resume linking</button>
    </template>
    <template v-else-if="db.linking && db.pendingConfirmations && !db.syncing">
      <span v-if="waiting">F95 paused requests until {{ new Date(db.f95RetryAt * 1000).toLocaleTimeString() }}. Checking earlier matches on OmniList.</span>
      <span v-else>Verifying matches on OmniList…</span>
      <button :disabled="db.pauseRequested" @click="db.pauseF95()">Pause verification</button>
    </template>
    <template v-else-if="db.f95Unavailable">
      <span>Could not check your F95 account. OmniList can still sync your games.</span>
      <button :disabled="locked" @click="db.retryF95()">Retry connection</button>
    </template>
    <template v-else-if="db.f95">
      <span v-if="!setup || db.f95Message">
        <template v-if="expected">F95 member #{{ expected }} · </template>
        <template v-if="waiting">F95 paused requests until {{ new Date(db.f95RetryAt * 1000).toLocaleTimeString() }}.</template>
        <template v-else-if="db.f95Message">{{ db.f95Message }}</template>
        <template v-else-if="expected && db.f95Method === true">Last verified in OmniList Browser. Your F95 session stays in that browser.</template>
        <template v-else-if="expected && db.f95Method === false">Last verified in Desktop. Your F95 session stays on this PC.</template>
        <template v-else-if="expected">Saved on your OmniList account. Desktop checks for your approved browser before each search session.</template>
        <template v-else>Use F95 to search for installed games missing from OmniList.</template>
      </span>
      <button v-if="signIn" :class="{primary:setup}" :disabled="locked" @click="db.connectF95()">Sign in to F95</button>
      <button v-else-if="db.f95Message" :disabled="locked" @click="db.retryF95()">Retry search</button>
      <button v-if="expected && !signIn && !compact && !setup" :disabled="locked" @click="db.connectF95()">Check F95 sign-in</button>
      <button v-if="expected && !compact && !setup" @click="manage">Manage on OmniList</button>
    </template>
    <span v-else>Checking your F95 account…</span>
  </div>
</template>
