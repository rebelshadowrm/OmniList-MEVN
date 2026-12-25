<script setup lang="ts">
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { onMounted, onUnmounted, ref } from "vue";

type Channel = "stable" | "beta";
type Offer = { version: string; token: string; downloaded: boolean };
type UpdateProgress = {
  phase: "preparing" | "waiting" | "handoff" | "resumed";
  blockers: string[];
};
const status = ref<{
  currentVersion: string;
  enabled: boolean;
  channel?: Channel;
  offer?: Offer;
  startupWarning?: string;
  lastStartup?: { expectedVersion: string; state: "verified" | "pending" | "handoffFailed" };
}>();
const offer = ref<Offer>();
const busy = ref(false);
const restartDialog = ref<HTMLDialogElement>();
const message = ref("");
const progress = ref("");
const selection = ref<Channel>("stable");
const listeners: UnlistenFn[] = [];
let disposed = false;
function register(stop: UnlistenFn) {
  if (disposed) stop();
  else listeners.push(stop);
}

function showProgress({ phase, blockers }: UpdateProgress) {
  if (phase === "preparing") progress.value = "Pausing background checks…";
  if (phase === "waiting") progress.value = "Waiting for Desktop to finish " + blockers.join(" and ") + "…";
  if (phase === "handoff") progress.value = "Starting the installer…";
  if (phase === "resumed") progress.value = "";
}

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
    await Promise.all([
      listen<Channel>("desktop-update-channel-changed", event => showChannel(event.payload)).then(register),
      listen<UpdateProgress>("desktop-update-progress", event => showProgress(event.payload)).then(register),
      listen<Offer>("desktop-update-ready", event => {
        offer.value = event.payload;
        message.value = "";
      }).then(register),
    ]);
    if (disposed) return;
    status.value = await invoke("app_update_status");
    selection.value = status.value?.channel ?? "stable";
    offer.value = status.value?.offer ?? offer.value;
  } catch (error) {
    message.value = String(error);
  }
});

onUnmounted(() => {
  disposed = true;
  for (const stop of listeners) stop();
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
  if (!checked?.downloaded || busy.value) return;
  if (document.querySelector('[data-unsaved-edit="true"]')) {
    message.value = "Save or discard your unsaved game changes before restarting. Your update is ready.";
    return;
  }
  busy.value = true;
  message.value = "Preparing to restart…";
  const dialog = restartDialog.value;
  try {
    // The menu already runs in a modal. The Settings panel also needs to
    // prevent new edits after the dirty check, before native events arrive.
    if (dialog && !dialog.parentElement?.closest("dialog[open]")) dialog.showModal();
    await invoke("install_app_update", {
      token: checked.token,
      approved: true,
    });
    message.value = "App update handed to the installer.";
  } catch (error) {
    message.value = String(error);
  } finally {
    if (dialog?.open) dialog.close();
    progress.value = "";
    busy.value = false;
  }
}
</script>

<template>
  <section class="panel">
    <h2>Desktop app updates</h2>
    <p v-if="status">Current version {{ status.currentVersion }}</p>
    <p v-if="status?.startupWarning" role="status">{{ status.startupWarning }}</p>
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
    <dialog ref="restartDialog" class="desktop-updates-dialog" aria-label="Preparing to restart" @cancel.prevent>
      <p role="status">{{ progress || message }}</p>
    </dialog>
    <p v-if="progress || message" role="status">{{ progress || message }}</p>
  </section>
</template>
