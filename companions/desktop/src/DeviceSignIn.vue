<script setup lang="ts">
import { invoke } from "@tauri-apps/api/core";
import { onUnmounted, ref } from "vue";
import { action, useLibrary, type LinkStatus } from "./library";

defineProps<{ restoreFailed?: boolean }>();
const db = useLibrary();
const attempt = ref("");
const busy = ref(false);
const message = ref("");
let timer: number | undefined;
let mounted = true;

function stop() {
  window.clearTimeout(timer);
  attempt.value = "";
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
async function start() {
  busy.value = true;
  message.value = "";
  try {
    const result = await action<{ attempt: string; retryAfterMs: number }>(
      "device_start", { origin: "" },
    );
    if (!mounted) {
      await action("device_cancel", { attempt: result.attempt });
      return;
    }
    attempt.value = result.attempt;
    timer = window.setTimeout(poll, result.retryAfterMs);
    await openWebsite();
  } catch {
    message.value = "Could not start sign-in. Check your connection and try again.";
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
    <template v-if="db.account">
      <p>Connected as <strong>{{ db.account }}</strong></p>
      <button :disabled="busy || db.busy" @click="signOut">Sign out</button>
    </template>
    <template v-else-if="attempt">
      <p>Continue on the OmniList website and review the account and permissions.</p>
      <div class="toolbar">
        <button class="primary" :disabled="busy" @click="openWebsite">Open OmniList again</button>
        <button :disabled="busy" @click="cancel">Cancel sign-in</button>
      </div>
      <p>Waiting for approval on the website.</p>
    </template>
    <template v-else>
      <form class="settings-form" @submit.prevent="start">
        <button class="primary" :disabled="busy || db.busy">Sign in to OmniList</button>
      </form>
      <details v-if="restoreFailed">
        <summary>Trouble with a saved sign-in?</summary>
        <button :disabled="busy" @click="signOut">Clear saved sign-in</button>
      </details>
    </template>
    <p v-if="message" role="status">{{ message }}</p>
  </section>
</template>
