<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { open } from "@tauri-apps/plugin-dialog";
import {
  action,
  displayPath,
  lastPart,
  useLibrary,
  type Entry,
} from "./library";
const props = defineProps<{
  entry: Entry;
  section?: "saves" | "installations";
  editVersion?: boolean;
}>();
const db = useLibrary(),
  root = ref(""),
  selected = ref(""),
  title = ref(""),
  version = ref(""),
  launcher = ref(props.entry.launcher || "");
const launchers = computed(() => props.entry.details.launchers ?? []);
const versionField = ref<HTMLInputElement>();
onMounted(() => {
  if (props.editVersion) versionField.value?.focus();
});
function similarity(e: Entry) {
  if (
    e.details.fingerprint &&
    e.details.fingerprint === props.entry.details.fingerprint
  )
    return 2;
  return e.detectedTitle === props.entry.detectedTitle ? 1 : 0;
}
const candidates = computed(() =>
  db.entries
    .filter((e) => e.available && e.id !== props.entry.id)
    .sort((a, b) => similarity(b) - similarity(a)),
);
type Fields = Record<string, string | boolean>;
function apply(op: string, fields: Fields, message: string) {
  db.run(async () => {
    await action(op, { installation: props.entry.id, ...fields });
    return message;
  });
}
function addSave() {
  db.run(async () => {
    const path = await open({ directory: true });
    if (!path) return "";
    await action("add_save", { installation: props.entry.id, path });
    return "Save directory selected for backup.";
  });
}
interface Plan {
  original: string;
  source: string;
  root: string;
  warning: string;
  stagingBytes: number;
  reviewDigest: string;
  storage: { volume: string; current: number; input: number; staging: number; saveUpperBound: number | null; peakAdditional: number | null }[];
  proposed: string | { title: string; version: string | null };
  currentSaves: string[];
}
interface Review {
  canActivate: boolean;
  previousBytes: number;
  previousDigest: string | null;
  mapping: {
    source: string;
    destination: string | null;
    shared: boolean;
    persistentConflict: boolean;
  }[];
  from: string;
  to: string;
  title: string;
  version: string | null;
  currentSaves: string[];
  proposedSaves: string[];
  coverage: string;
  saveNamespace: string | null;
  migration: string;
}
const plan = ref<Plan>(),
  stageFields = ref<Fields>(),
  review = ref<Review>(),
  reviewed = ref(""),
  next = ref(""),
  keepPrevious = ref(false),
  discardApproval = ref("");
function preview(kind: "move" | "directory" | "zip") {
  db.run(async () => {
    plan.value = undefined;
    stageFields.value = undefined;
    const fields: Fields = { installation: props.entry.id, root: root.value };
    if (kind !== "move") {
      const source = await open(
        kind === "zip"
          ? { filters: [{ name: "Game ZIP", extensions: ["zip"] }] }
          : { directory: true },
      );
      if (!source) return "";
      fields.source = source;
    }
    plan.value = await action<Plan>("plan", fields);
    stageFields.value = { ...fields, expected: plan.value.reviewDigest };
    return "";
  });
}
function stage() {
  db.run(async () => {
    if (!stageFields.value) return "";
    const r = await action<{ operation: string }>("stage", stageFields.value);
    plan.value = undefined;
    stageFields.value = undefined;
    review.value = await action<Review>("review", { operation: r.operation });
    reviewed.value = r.operation;
    next.value = "activate";
    keepPrevious.value = false;
    discardApproval.value = "";
    return "Staged copy verified. Review before activating.";
  });
}
function inspect(id: string, rollback: boolean) {
  db.run(async () => {
    review.value = undefined;
    review.value = await action<Review>("review", { operation: id });
    reviewed.value = id;
    next.value = rollback ? "rollback" : "activate";
    keepPrevious.value = false;
    discardApproval.value = "";
    return "";
  });
}
function confirm() {
  db.run(async () => {
    const fields: Record<string, unknown> = { operation: reviewed.value };
    if (next.value === "activate" && review.value?.previousDigest && !keepPrevious.value) {
      fields.discard_previous = discardApproval.value;
      fields.reviewed_previous = review.value.previousDigest;
    }
    const outcome = await action<{ previous?: { state: string; removedBytes: number; message?: string } }>(next.value, fields);
    review.value = undefined;
    if (outcome.previous?.state === "purged") return `Active installation updated. ${outcome.previous.removedBytes.toLocaleString()} bytes removed from the previous game.`;
    if (outcome.previous) return `Active installation updated. Previous game cleanup needs review. ${outcome.previous.message || ""}`;
    return "Active installation updated. The previous directory is retained.";
  });
}
function abandon(id: string) {
  db.run(async () => {
    await action("abandon", { operation: id });
    review.value = undefined;
    return "Operation closed. Staged files remain at the displayed path.";
  });
}
const cleanup = ref<{ retained: string; active: string; recovery: string }>(),
  cleanupId = ref("");
function checkCleanup(operation: string) {
  db.run(async () => {
    cleanup.value = await action("cleanup_preview", { operation });
    cleanupId.value = operation;
    return "";
  });
}
function reveal() {
  db.run(async () => {
    await action("reveal_retained", { operation: cleanupId.value });
    return "Opened the retained copy in your file manager.";
  });
}
</script>
<template>
  <template v-if="section !== 'installations'">
    <p v-for="p in entry.manual" :key="p">
      {{ displayPath(p) }} · Selected manually
      <button
        @click="apply('remove_save', { path: p }, 'Directory deselected.')"
      >
        Deselect
      </button>
    </p>
    <p
      v-for="p in entry.details.saveSuggestions?.filter(
        (p) => !entry.manual.includes(p),
      )"
      :key="p"
    >
      Possible save directory with persistent data · {{ displayPath(p) }}
      <button @click="apply('add_save', { path: p }, 'Directory selected.')">
        Include in backups
      </button>
    </p>
    <button @click="addSave">Select save directory</button>
  </template>
  <template v-if="section !== 'saves'">
    <details :open="editVersion">
      <summary>Installation settings</summary>
      <p>
        Title source · {{ entry.details.titleSource || "Unknown" }}<br />Version
        source · {{ entry.details.versionSource || "Unknown" }}
      </p>
      <label
        >Media title <input v-model="title" :placeholder="entry.title"
      /></label>
      <button
        :disabled="!title.trim()"
        @click="apply('configure', { title }, 'Title saved.')"
      >
        Save title
      </button>
      <p>
        <label
          >Version override
          <input ref="versionField" v-model="version" :placeholder="entry.version || 'Unknown'"
        /></label>
        <button
          @click="
            apply('configure', { version }, 'Version preference updated.')
          "
        >
          Apply version
        </button>
      </p>
      <p v-if="entry.available && !launchers.length">No launch target detected for this copy.</p>
      <p v-else-if="entry.available && (launchers.length > 1 || !entry.launcher)">
        <select v-model="launcher" aria-label="Native launcher">
          <option value="">Choose a launcher</option>
          <option v-for="p in launchers" :key="p" :value="p">
            {{ displayPath(p) }}
          </option>
        </select>
        <button
          :disabled="!launcher"
          @click="apply('configure', { launcher }, 'Launcher selected.')"
        >
          Use launcher
        </button>
      </p>
      <label v-if="(entry.details.engine || 'Ren\'Py') === 'Ren\'Py'"
        ><input
          type="checkbox"
          :checked="entry.postBackup"
          @change="
            apply(
              'configure',
              { post_backup: !entry.postBackup },
              'Backup preference saved.',
            )
          "
        />
        Create a verified backup after a confirmed session exit</label
      >
    </details>
    <details v-if="!entry.available">
      <summary>Reassociate a moved installation</summary>
      <p>
        Choose its newly discovered location. This keeps the missing
        installation’s identity and history.
      </p>
      <select v-model="selected" aria-label="Discovered installation">
        <option value="">Choose installation</option>
        <option v-for="e in candidates" :value="e.id" :key="e.id">
          {{
            similarity(e) === 2
              ? "Matching package sample - "
              : similarity(e) === 1
                ? "Matching title · "
                : ""
          }}{{ e.title }} · {{ lastPart(e.path) }}
        </option>
      </select>
      <button
        :disabled="!selected"
        @click="
          apply(
            'reassociate',
            { discovered: selected },
            'Location reassociated.',
          )
        "
      >
        Confirm reassociation
      </button>
    </details>
    <details v-else :open="entry.operations.some((op) => op.status === 'ready' || op.status === 'staging')">
      <summary>Move or update installation</summary>
      <label
        >Destination library
        <select v-model="root" @change="plan = undefined">
          <option value="">Choose a registered root</option>
          <option v-for="p in db.roots" :key="p">{{ displayPath(p) }}</option>
        </select></label
      >
      <p>
        <button :disabled="!root" @click="preview('move')">Preview move</button>
        <button :disabled="!root" @click="preview('directory')">
          Import directory
        </button>
        <button :disabled="!root" @click="preview('zip')">Import ZIP</button>
      </p>
      <section class="panel" v-if="plan">
        <h3>Staging preview</h3>
        <p>{{ displayPath(plan.source) }} → {{ displayPath(plan.root) }}</p>
        <p>
          {{
            typeof plan.proposed === "string"
              ? plan.proposed
              : plan.proposed.title +
                " · " +
                (plan.proposed.version || "Unknown version")
          }}
        </p>
        <p>{{ plan.warning }}</p>
        <ul>
          <li v-for="volume in plan.storage" :key="volume.volume">
            {{ volume.volume }} · {{ volume.current.toLocaleString() }} B current install · {{ volume.input.toLocaleString() }} B existing input · {{ volume.staging.toLocaleString() }} B staged ·
            {{ volume.saveUpperBound === null ? 'Save space unknown' : `Up to ${volume.saveUpperBound.toLocaleString()} B for saves` }} ·
            {{ volume.peakAdditional === null ? 'Peak free space unknown' : `Up to ${volume.peakAdditional.toLocaleString()} B additional file contents` }}
          </li>
        </ul>
        <button @click="stage">Stage verified copy</button>
      </section>
      <section v-for="op in entry.operations" :key="op.id" class="panel">
        <button
          v-if="
            op.kind === 'move' &&
            op.status === 'active' &&
            entry.path === op.destination
          "
          @click="checkCleanup(op.id)"
        >
          Review retained copy
        </button>
        <b>{{ op.kind }} · {{ op.status }}</b>
        <p>{{ displayPath(op.container) }}</p>
        <button
          v-if="
            op.status === 'ready' ||
            (op.status === 'active' && op.destination === entry.path)
          "
          @click="inspect(op.id, op.status === 'active')"
        >
          {{ op.status === "active" ? "Review rollback" : "Review activation" }}
        </button>
        <button
          v-if="['staging', 'failed', 'ready'].includes(op.status)"
          @click="abandon(op.id)"
        >
          Abandon operation
        </button>
      </section>
    </details>
    <section v-if="review" class="panel">
      <h3>{{ review.title }} · {{ review.version || "Unknown version" }}</h3>
      <p>{{ displayPath(review.from) }} → {{ displayPath(review.to) }}</p>
      <p>
        Current save locations ·
        {{
          review.currentSaves.map(displayPath).join(", ") || "None identified"
        }}
      </p>
      <p v-for="m in review.mapping" :key="m.source">
        {{ displayPath(m.source) }} &rarr;
        {{ m.destination || "Manual destination required" }}<br />{{
          m.shared
            ? "Shared location. The active and retained versions can both change these saves."
            : "Review the recovery copy before migration."
        }}
        <b v-if="m.persistentConflict"
          >Both locations contain persistent data. Keep both states separate.</b
        >
      </p>
      <p>Target save namespace · {{ review.saveNamespace || "Unresolved" }}</p>
      <p>
        Detected target locations ·
        {{
          review.proposedSaves.map(displayPath).join(", ") || "None observed"
        }}
      </p>
      <p>{{ review.coverage }}. {{ review.migration }}</p>
      <p v-if="!review.canActivate">This package needs an authored title before it can replace the current installation.</p>
      <template v-if="review.previousDigest">
        <label><input v-model="keepPrevious" type="checkbox" /> Keep full previous game for rollback ({{ review.previousBytes.toLocaleString() }} B)</label>
        <label v-if="!keepPrevious">Type PERMANENTLY DELETE to remove the reviewed previous installation after a verified save backup.
          <input v-model="discardApproval" autocomplete="off" />
        </label>
      </template>
      <button class="primary" :disabled="!review.canActivate || (!!review.previousDigest && !keepPrevious && discardApproval !== 'PERMANENTLY DELETE')" @click="confirm">
        {{
          next === "activate"
            ? review.previousDigest && !keepPrevious ? "Back up saves, activate and remove previous game" : "Back up known saves and activate"
            : "Back up known saves and roll back"
        }}
      </button>
      <button @click="review = undefined">Cancel</button>
    </section>
    <section v-if="cleanup" class="panel">
      <h3>Retained copy verified</h3>
      <p>{{ displayPath(cleanup.retained) }}</p>
      <p>Active copy: {{ displayPath(cleanup.active) }}</p>
      <p>{{ cleanup.recovery }}</p>
      <button @click="reveal">Show in file manager</button>
    </section>
  </template>
</template>
