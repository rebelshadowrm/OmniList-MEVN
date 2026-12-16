<script setup lang="ts">
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { onMounted, onUnmounted, ref } from "vue";

type Channel = "stable" | "beta";
type Offer = { version: string; token: string; downloaded: boolean };
const status = ref<{
  currentVersion: string;
  enabled: boolean;
  channel?: Channel;
  offer?: Offer;
  lastStartup?: { expectedVersion: string; state: "verified" | "pending" | "handoffFailed" };
}>();
const offer = ref<Offer>();
const busy = ref(false);
const message = ref("");
const selection = ref<Channel>("stable");
let unlisten: UnlistenFn | undefined;
let disposed = false;

function showChannel(channel: Channel) {
  if (status.value?.channel && status.value.channel !== channel) {
    status.value.channel = channel;
    offer.value = undefined;
    message.value = "";
  }
  selection.value = channel;
}

onMounted(async () => {
  try {
    const stop = await listen<Channel>("desktop-update-channel-changed", event => showChannel(event.payload));
    if (disposed) {
      stop();
      return;
    }
    unlisten = stop;
    status.value = await invoke("app_update_status");
    selection.value = status.value?.channel ?? "stable";
    offer.value = status.value?.offer;
  } catch (error) {
    message.value = String(error);
  }
});

onUnmounted(() => {
  disposed = true;
  unlisten?.();
});

async function changeChannel() {
  busy.value = true;
  message.value = "";
  try {
    showChannel(await invoke<Channel>("set_app_update_channel", { selection: selection.value }));
  } catch (error) {
    selection.value = status.value?.channel ?? "stable";
    message.value = String(error);
  } finally {
    busy.value = false;
  }
}

async function check() {
  busy.value = true;
  offer.value = undefined;
  message.value = "Checking for an app update…";
  try {
    offer.value =
      (await invoke<typeof offer.value | null>("check_app_update")) ??
      undefined;
    message.value = offer.value ? "" : "No newer app version is available.";
  } catch (error) {
    message.value = String(error);
  } finally {
    busy.value = false;
  }
}

async function download() {
  const checked = offer.value;
  if (!checked || checked.downloaded) return;
  busy.value = true;
  message.value = "Downloading and verifying the signed app update. You can keep working.";
  try {
    offer.value = await invoke("download_app_update", { token: checked.token });
    message.value = "";
  } catch (error) {
    message.value = String(error);
  } finally {
    busy.value = false;
  }
}

async function install() {
  const checked = offer.value;
  if (!checked?.downloaded) return;
  busy.value = true;
  message.value = "Handing off to the installer…";
  try {
    await invoke("install_app_update", {
      token: checked.token,
      approved: true,
    });
    message.value = "App update handed to the installer.";
  } catch (error) {
    message.value = String(error);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <section class="panel">
    <h2>Desktop app updates</h2>
    <p v-if="status">Current version {{ status.currentVersion }}</p>
    <p v-if="status?.lastStartup?.state === 'verified'">Startup verified for version {{ status.lastStartup.expectedVersion }}.</p>
    <p v-else-if="status?.lastStartup?.state === 'pending'">Startup for version {{ status.lastStartup.expectedVersion }} has yet to be verified.</p>
    <p v-else-if="status?.lastStartup?.state === 'handoffFailed'">The last update could not start its installer.</p>
    <p v-if="status && !status.enabled">
      App updates are disabled in this installation.
    </p>
    <p v-if="status?.channel">
      <label>Update channel
        <select v-model="selection" :disabled="busy" @change="changeChannel">
          <option value="stable">Stable</option>
          <option value="beta">Beta</option>
        </select>
      </label>
    </p>
    <button :disabled="!status?.enabled || busy || offer?.downloaded" @click="check">
      Check for updates
    </button>
    <div v-if="offer">
      <p>App version {{ offer.version }} is available.</p>
      <p v-if="offer.downloaded">Verified and ready. Desktop will close and reopen when you install.</p>
      <button v-if="!offer.downloaded" class="primary" :disabled="busy" @click="download">
        Download update
      </button>
      <button v-else class="primary" :disabled="busy" @click="install">
        Restart and install
      </button>
    </div>
    <p v-if="message" role="status">{{ message }}</p>
  </section>
</template>
