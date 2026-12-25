<script setup lang="ts">
import { invoke } from "@tauri-apps/api/core";
import { onUnmounted, ref } from "vue";
import { action, useLibrary, type LinkStatus } from "./library";

defineProps<{ restoreFailed?: boolean }>();
const db = useLibrary();
const attempt = ref("");
const approvalLink = ref("");
const busy = ref(false);
const message = ref("");
let timer: number | undefined;
let mounted = true;

function stop() {
  window.clearTimeout(timer);
  attempt.value = "";
  approvalLink.value = "";
}
async function poll() {
  if (!mounted || !attempt.value) return;
  const pending = attempt.value;
  try {
    const result = await action<LinkStatus>("device_poll", { attempt: pending });
    if (!mounted || pending !== attempt.value) return;
    if (result.state === "pending") {
      timer = window.setTimeout(poll, result.retryAfterMs);
      return;
    }
    stop();
    if (result.state === "connected") {
      db.setAccount(result);
      message.value = "";
    } else {
      message.value =
        result.state === "denied"
          ? "The website declined this sign-in."
          : "This sign-in request expired. Try again.";
    }
  } catch {
    if (!mounted || pending !== attempt.value) return;
    stop();
    message.value = "Sign-in could not finish. Try again.";
  }
}
async function start(manual = false) {
  busy.value = true;
  message.value = "";
  try {
    const target = await db.checkWebsite();
    if (!mounted || (target.mode !== "rehearsal" && target.missing?.length)) return;
    const result = await action<{ attempt: string; retryAfterMs: number }>(
      "device_start", { origin: "" },
    );
    if (!mounted) {
      await action("device_cancel", { attempt: result.attempt });
      return;
    }
    attempt.value = result.attempt;
    timer = window.setTimeout(poll, result.retryAfterMs);
    if (manual) {
      const address = await invoke<string>("verification_link",{attempt:result.attempt});
      if (mounted && attempt.value === result.attempt) approvalLink.value = address;
    } else await openWebsite();
  } catch {
    message.value = db.target?.mode === "personal"
      ? "Cannot reach the persistent library. Start the PC Website, then try again."
      : "Could not start sign-in. Check your connection and try again.";
  } finally {
    busy.value = false;
  }
}
async function check() {
  busy.value = true;
  message.value = "";
  try {
    const target = await db.checkWebsite();
    if (!target.missing?.length) message.value = "Website ready for account and game sync.";
  } catch {
    message.value = "Website unreachable or unavailable. Compatibility could not be checked.";
  } finally {
    busy.value = false;
  }
}
async function openWebsite() {
  message.value = "";
  try {
    await invoke("open_device_verification", { attempt: attempt.value });
  } catch {
    if (attempt.value) message.value = "Could not open OmniList in your browser. Try opening it again.";
  }
}
async function cancel() {
  const pending = attempt.value;
  busy.value = true;
  window.clearTimeout(timer);
  try {
    await action("device_cancel", { attempt: pending });
    if (pending === attempt.value) stop();
  } catch {
    if (mounted && pending === attempt.value) {
      message.value = "Could not cancel sign-in. Try again.";
      void poll();
    }
  } finally {
    busy.value = false;
  }
}
async function signOut() {
  busy.value = true;
  message.value = "";
  try {
    const result = await action<LinkStatus>("device_disconnect");
    db.setAccount(result);
    message.value = result.revoked
      ? "Signed out of OmniList Desktop."
      : "Signed out on this device. To revoke the website session, use Connected apps on the OmniList link page.";
  } catch {
    message.value = "Could not sign out on this device. Try again.";
  } finally {
    busy.value = false;
  }
}
onUnmounted(() => {
  mounted = false;
  if (attempt.value) {
    void cancel();
  }
});
</script>

<template>
  <section class="panel">
    <h2>OmniList account</h2>
    <p><strong>{{ db.libraryLabel }}</strong> · {{ db.target?.origin || db.accountOrigin }}</p>
    <p v-if="db.target?.mode === 'personal'">
      This library stays on this PC. Your hosted account is separate.
    </p>
    <p v-if="db.target?.missing?.length && db.target.mode !== 'rehearsal'" role="alert">
      Website upgrade needed. Missing {{ db.target.missing.join(", ") }}.
    </p>
    <template v-if="db.account">
      <p>Connected as <strong>{{ db.account }}</strong> · {{ db.syncLabel }}</p>
      <small v-if="db.accountId">Owner {{ db.accountId }}</small>
      <p v-if="db.inventory">
        Installed and played games · {{ db.inventory.count }} F95 records shared with your account ·
        {{ db.inventory.complete ? "Scanned folders covered" : "Partial coverage. Missing games are unknown." }}
        <br />
        <small>Desktop checks installed games on sign-in and after scans. Games get public pages, marked Details needed when incomplete. Ratings and progress follow your profile. Installation details stay private. Paths and save files stay on this PC.</small>
      </p>
      <p v-else-if="!db.syncing">Installation information is unavailable. Refresh your account to check again.</p>
      <button :disabled="busy || db.busy || db.syncing" @click="db.syncAccount(false)">Refresh account</button>
      <button :disabled="busy || db.busy" @click="signOut">Sign out</button>
    </template>
    <template v-else-if="attempt">
      <p>Continue on the OmniList website and review the account and permissions.</p>
      <div v-if="approvalLink">
        <p>Copy this temporary link into your chosen browser profile on this PC. Keep the link private.</p>
        <input aria-label="Website approval link" readonly :value="approvalLink"
          @focus="($event.target as HTMLInputElement).select()" />
      </div>
      <div class="toolbar">
        <button v-if="!approvalLink" class="primary" :disabled="busy" @click="openWebsite">Open OmniList again</button>
        <button :disabled="busy" @click="cancel">Cancel sign-in</button>
      </div>
      <p>Waiting for approval on the website.</p>
    </template>
    <template v-else>
      <p>Sign in to restore My List and match your installed games. You can set up F95 searches after signing in.</p>
      <form class="settings-form" @submit.prevent="start()">
        <button class="primary" :disabled="busy || db.busy">Sign in to OmniList</button>
        <button type="button" :disabled="busy || db.busy" @click="start(true)">Use another browser</button>
      </form>
      <details v-if="restoreFailed">
        <summary>Trouble with a saved sign-in?</summary>
        <button :disabled="busy" @click="signOut">Clear saved sign-in</button>
      </details>
    </template>
    <button v-if="!attempt" :disabled="busy || db.busy || db.syncing" @click="check">Check Website compatibility</button>
    <p v-if="message" role="status">{{ message }}</p>
  </section>
</template>

<style scoped>
input[readonly] { width: 100%; margin-bottom: 12px; }
</style>
