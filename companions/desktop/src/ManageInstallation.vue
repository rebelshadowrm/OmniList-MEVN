<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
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
  updateSources?: Entry[];
}>();
const db = useLibrary(),
  root = ref(""),
  updateZip = ref(""),
  selected = ref(""),
  title = ref(""),
  version = ref(""),
  launcher = ref(props.entry.launcher || "");
const savedLauncher = ref(launcher.value);
const changedLauncher = computed(() => launcher.value !== savedLauncher.value);
const replacedLauncher = computed(() => (props.entry.launcher || "") !== savedLauncher.value);
const dirty = computed(() => !!title.value || !!version.value || launcher.value !== savedLauncher.value);
watch(() => props.entry.launcher, (value) => {
  if (!changedLauncher.value) savedLauncher.value = launcher.value = value || "";
});
function resetEdits() {
  title.value = version.value = "";
  savedLauncher.value = launcher.value = props.entry.launcher || "";
}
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
    if (op === "configure") {
      if (fields.title === title.value) title.value = "";
      if (fields.version === version.value) version.value = "";
      if (typeof fields.launcher === "string") savedLauncher.value = fields.launcher;
      if (fields.reset_launcher) savedLauncher.value = launcher.value = "";
    }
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
  sourceDigest?: string | null;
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
  next = ref("");
function preview(kind: "move" | "directory" | "zip", selectedSource?: string) {
  db.run(async () => {
    plan.value = undefined;
    stageFields.value = undefined;
    const fields: Fields = { installation: props.entry.id, root: root.value };
    if (kind !== "move") {
      const source = selectedSource || (kind === "zip" && updateZip.value ? updateZip.value : await open(
        kind === "zip"
          ? { filters: [{ name: "Game ZIP", extensions: ["zip"] }] }
          : { directory: true },
      ));
      if (!source) return "";
      if (kind === "zip" && !/\.zip$/i.test(source)) return "Choose a ZIP file for this update.";
      fields.source = source;
    }
    plan.value = await action<Plan>("plan", fields);
    if (kind === "zip" && !plan.value.sourceDigest) {
      plan.value = undefined;
      return "Choose a regular ZIP file for this update.";
    }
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
    return "Staged copy verified. Review before activating.";
  });
}
function inspect(id: string, rollback: boolean) {
  db.run(async () => {
    review.value = undefined;
    review.value = await action<Review>("review", { operation: id });
    reviewed.value = id;
    next.value = rollback ? "rollback" : "activate";
    return "";
  });
}
function confirm() {
  db.run(async () => {
    await action(next.value, { operation: reviewed.value });
    review.value = undefined;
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
    <section v-if="entry.available && (launchers.length > 1 || !entry.launcher || entry.details.launcherChosen)"
      class="panel" :data-unsaved-edit="changedLauncher || undefined" aria-label="Launcher for this copy">
      <h3>Launcher for this copy</h3>
      <p v-if="!launchers.length">No launch target detected for this copy.</p>
      <template v-else>
        <p>{{ entry.launcher ? 'Play uses ' + lastPart(entry.launcher) + '.' : 'Choose which file Play should open.' }}
          Saving a choice leaves every file in place.</p>
        <div class="toolbar">
          <select v-model="launcher" data-launcher-picker aria-label="Native launcher" :disabled="db.busy || replacedLauncher">
            <option disabled value="">Choose a launcher</option>
            <option v-for="p in launchers" :key="p" :value="p" :title="displayPath(p)">
              {{ launchers.some(other => other !== p && lastPart(other) === lastPart(p)) ? displayPath(p) : lastPart(p) }}
            </option>
          </select>
          <button class="primary" :disabled="db.busy || !launcher || !changedLauncher || replacedLauncher"
            @click="apply('configure', { launcher, expected_launcher: savedLauncher }, 'Launcher saved for this copy.')">
            Use launcher
          </button>
          <button v-if="changedLauncher || replacedLauncher" class="quiet" :disabled="db.busy"
            @click="savedLauncher = launcher = entry.launcher || ''">Discard launcher change</button>
          <button v-else-if="entry.details.launcherChosen" class="quiet" :disabled="db.busy"
            @click="apply('configure', { reset_launcher: true, expected_launcher: savedLauncher }, 'Original launcher settings restored.')">
            Reset launcher
          </button>
        </div>
        <p v-if="replacedLauncher" role="status">The launcher changed since you opened this page. Discard the pending change to see the latest choice.</p>
        <p v-else-if="launcher" class="path">{{ displayPath(launcher) }}</p>
      </template>
    </section>
    <details :open="editVersion" :data-unsaved-edit="dirty || undefined">
      <summary>Installation settings</summary>
      <button v-if="dirty" class="quiet" type="button" @click="resetEdits">Discard unsaved installation edits</button>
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
        <select v-model="root" aria-label="Destination library" @change="plan = undefined">
          <option value="">Choose a registered root</option>
          <option v-for="d in db.directories.filter(d => d.role !== 'backup')" :key="d.path" :value="d.path">
            {{ displayPath(d.path) }}
          </option>
        </select></label
      >
      <p>
        <button :disabled="!root" @click="preview('move')">Preview move</button>
        <button :disabled="!root" @click="preview('directory')">
          Import directory
        </button>
      </p>
      <div v-if="updateSources?.length" class="toolbar">
        <button v-for="copy in updateSources" :key="copy.id" :disabled="!root || db.busy"
          @click="preview('directory', copy.path)">Preview update from {{ lastPart(copy.path) }}</button>
      </div>
      <div class="line">
        <label>Update ZIP
          <input v-model.trim="updateZip" aria-label="Update ZIP" autocomplete="off" spellcheck="false"
            placeholder="Paste the full file path" :disabled="db.busy" @input="plan = undefined" />
        </label>
        <button :disabled="!root || db.busy" @click="preview('zip')">{{ updateZip ? 'Preview update ZIP' : 'Import ZIP' }}</button>
      </div>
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
      <p v-if="review.previousDigest">
        Your previous game stays available for rollback ({{ review.previousBytes.toLocaleString() }} B).
        Try the new version and check your saves before selecting the old copy in Cleanup.
      </p>
      <button class="primary" :disabled="!review.canActivate || db.busy" @click="confirm">
        {{
          next === "activate"
            ? "Back up known saves and activate"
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
