<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { action, displayPath, lastPart, titleSearchKey, useLibrary, type Entry, type Media } from "./library";
import { compareBuilds, displayName, installationTerms, installationsFor, libraryFamilies, partEdit, type Family,
  type playableChoices } from "./workFamilies";

const props = defineProps<{
  game: Media;
  selected?: Entry;
  family?: Family;
  entries: Entry[];
  plan: ReturnType<typeof playableChoices>;
  waiting: boolean;
  needsChoice: boolean;
}>();
const emit = defineEmits<{ choose: [string,string] }>();
const db = useLibrary();
const saving = ref(false);
const message = ref("");
const error = ref("");
const partName = ref("");
const original = shallowRef<Entry>();
const filter = ref("");
const target = ref("");
const currentEntries = computed(() => props.entries.filter(e => props.game.installations.includes(e.id)));
const groupedEntries = computed(() => props.family?.grouped && !props.family.earlierRecord ? props.entries : currentEntries.value);
const hasOverride = computed(() => groupedEntries.value.some(e => e.partView?.family));
const several = computed(() => props.plan.rows.length > 1 || props.entries.length > 1);
const active = computed(() => props.plan.rows.find(item => item.entry.id === props.selected?.id));
const primary = computed(() => props.plan.rows.find(item => item.preferred));
const duplicateOrder = computed(() =>
  active.value?.entry.partView?.role === "duplicate" && primary.value && primary.value !== active.value
    ? compareBuilds(active.value,primary.value) : undefined);
function chooseOffline(entry: Entry) {
  // Several local records can share one visible account page. Keep the
  // precise installation ID for history, but navigate via the page that owns it.
  const owner = (props.family?.games ?? [props.game]).find(game => game.installations.includes(entry.id));
  if (owner) emit("choose", owner.id, entry.id);
}
function pageStatus(game: Media) {
  if (!game.accountTracked) return "No My List entry";
  return [game.accountNeedsDetails ? "Page needs details" : "Page has required details",
    ...(game.accountProviders || [])].join(" · ");
}
const mixedPages = computed(() => new Set(props.plan.rows.map(item => pageStatus(item.game))).size > 1);
const dirty = computed(() => partName.value !== (original.value?.partView?.label || ""));
function resetLabel() {
  original.value = props.selected;
  partName.value = original.value?.partView?.label || "";
}
watch(() => props.selected, (next, previous) => {
  if (!dirty.value || next?.id !== previous?.id) resetLabel();
}, {immediate:true});
watch(filter, () => { target.value = ""; });
const candidates = computed(() => {
  const q = titleSearchKey(filter.value);
  if (!q) return [];
  const rows = new Map(db.entries.map(e => [e.id,e]));
  const skip = new Set(props.entries.map(e => e.id));
  return db.media.filter(game => {
    if (!game.installed || game.installations.some(id => skip.has(id))) return false;
    const names = [displayName(game), game.title, game.identity?.title, ...game.aliases,
      ...(game.details?.aliases ?? []), ...installationsFor(game,rows).flatMap(installationTerms)];
    return names.some(name => name && titleSearchKey(name).includes(q));
  }).slice(0,40);
});
type Edit = ReturnType<typeof partEdit>;
const undo = shallowRef<Edit[]>([]);
async function save(edits:Edit[], success:string, undoing=false) {
  if (saving.value || !edits.length) return;
  const generation = db.accountGeneration;
  saving.value = true;
  error.value = message.value = "";
  let committed = false;
  try {
    await action("library_part",{edits});
    if (generation !== db.accountGeneration) return;
    committed = true;
    undo.value = undoing ? [] : edits.map(e => ({...e,before:e.after,after:e.before}));
    message.value = success;
    filter.value = target.value = "";
    await db.refresh(false,[...new Set(edits.map(e => e.media))]);
    if (generation === db.accountGeneration) resetLabel();
  } catch (e) {
    if (generation === db.accountGeneration)
      error.value = committed ? "Saved on this device. Refresh the library to see your change." : String(e);
  } finally { saving.value = false; }
}
function label(value: string | null) {
  if (original.value)
    void save([partEdit(original.value, {label:value})],value ? "Part label saved." : "Automatic part label restored.");
}
function prefer() {
  if (!props.selected?.available || !props.selected.launcher) return;
  const choice = props.selected.partView?.preferred ? undefined : props.selected.id;
  // Compare even unchanged siblings, so simultaneous preferences cannot
  // both win when two windows previously saw no selected copy.
  const edits = groupedEntries.value.map(e => partEdit(e,{preferred:e.id === choice}));
  void save(edits, choice ? "This copy will open first." : "Opening preference removed.");
}
function markRole(event: Event) {
  if (!props.selected) return;
  const value = (event.target as HTMLSelectElement).value;
  const role = value === "independent" || value === "update" || value === "duplicate" ? value : undefined;
  void save([partEdit(props.selected,{role})], "Installation role saved.");
}
function groupWith() {
  const other = candidates.value.find(g => g.id === target.value);
  if (!other || dirty.value) return;
  const groups = libraryFamilies(db.media,db.entries);
  const related = groups.get(other.id);
  const games = related?.grouped && !related.earlierRecord ? related.games : [other];
  const rows = new Map(db.entries.map(e => [e.id,e]));
  const merged = [...groupedEntries.value, ...games.flatMap(g => installationsFor(g,rows))];
  const family = crypto.randomUUID();
  void save(merged.map(e => partEdit(e,{family})), "Grouped on this device.");
}
function split() {
  const edits = currentEntries.value.map(e => partEdit(e,{family:"separate"}));
  // Splitting a manual pair should not strand the other entry in an
  // invisible one-member group which suppresses all future suggestions.
  if (props.family?.personal && props.family.games.length === 2)
    for (const row of props.entries)
      if (!props.game.installations.includes(row.id)) edits.push(partEdit(row,{family:null}));
  void save(edits, "This entry will appear separately.");
}
function automatic() {
  void save(groupedEntries.value.map(e => partEdit(e,{family:null})), "Local grouping reset.");
}
async function groupThread(grouped: boolean | null) {
  // Respect explicit decisions saved by earlier releases of Desktop.
  const f = props.family;
  if (!f?.thread || dirty.value || saving.value) return;
  const generation = db.accountGeneration;
  saving.value = true;
  error.value = "";
  try {
    await action("library_family",{thread:f.thread,grouped});
    if (generation === db.accountGeneration) undo.value = [];
    if (generation === db.accountGeneration) await db.refresh(false,f.games.map(g => g.id));
  } catch (e) {
    if (generation === db.accountGeneration) error.value = String(e);
  } finally {saving.value = false;}
}
</script>
<template>
  <section v-if="entries.length" class="part-picker" :class="{panel:several,'release-family':several}"
    :aria-label="several ? 'Related releases' : 'Local game options'" :data-unsaved-edit="dirty || saving || undefined">
    <template v-if="several">
      <div class="toolbar">
        <h2>{{ family?.earlierRecord ? "Installation records" : "Parts and copies" }}</h2>
        <span v-if="!family?.earlierRecord">{{ plan.parts }} {{ plan.parts === 1 ? 'part' : 'parts' }} · {{ plan.copies }} installed</span>
        <small v-if="family?.grouped">{{ family.reason }}</small>
      </div>
      <div class="variants">
        <button type="button" v-for="item in plan.rows" :key="item.entry.id"
          :title="[displayName(item.game), item.role, pageStatus(item.game), displayPath(item.entry.path)].filter(Boolean).join(' · ')"
          :aria-current="item.entry.id===selected?.id && !needsChoice ? 'true' : undefined"
          :disabled="waiting || saving || dirty || (item.entry.id===selected?.id && !needsChoice)"
          @click="emit('choose',item.game.id,item.entry.id)"><template v-if="family?.earlierRecord">Installed · </template>{{ item.label }}<small v-if="mixedPages"> · {{ pageStatus(item.game) }}</small></button>
        <button type="button" v-for="e in entries.filter(e => !e.available)" :key="e.id"
          :title="displayPath(e.path)" :disabled="waiting || saving || dirty || (e.id===selected?.id && !needsChoice)"
          @click="chooseOffline(e)"><template v-if="family?.earlierRecord">Earlier record · {{ e.detectedTitle }}</template><template v-else>{{ e.partView?.label || e.detectedTitle }} · {{ e.version || 'Unknown version' }} · Offline</template></button>
      </div>
      <small v-if="waiting" role="status">Opening part…</small>
      <small v-else-if="needsChoice">Choose the part or folder you want to play.</small>
      <template v-else-if="active">
        <div class="line">
          <span class="path">
            <strong v-if="active.role">{{ active.role }} · </strong>{{ active.entry.launcher ? lastPart(active.entry.launcher) : 'No launcher selected' }}
            <small v-if="active.preferred">Opens first</small>
          </span>
          <button v-if="db.account && active.entry.launcher && !family?.earlierRecord" type="button" class="quiet"
            :disabled="waiting || saving || dirty" @click="prefer">{{ active.preferred ? 'Clear primary' : 'Use as primary' }}</button>
        </div>
        <label v-if="db.account">Installation role
          <select :value="active.entry.partView?.role || ''" :disabled="waiting || saving || dirty" @change="markRole">
            <option value="">Automatic</option>
            <option value="independent">Independent executable</option>
            <option value="update">Update</option>
            <option value="duplicate">Duplicate</option>
          </select>
        </label>
        <p v-if="duplicateOrder !== undefined && duplicateOrder > 0" role="status">
          This copy is newer than the primary. Check the versions and saves before removing it.
        </p>
      </template>
      <div v-if="db.account && family?.thread && !family.confirmedThread" class="toolbar">
        <button type="button" :disabled="dirty || waiting || saving"
          @click="groupThread(!family.grouped)">{{ family.grouped ? 'Show separately in Library' : 'Group in Library' }}</button>
        <button v-if="game.identity?.grouped!=null" type="button" class="quiet"
          :disabled="dirty || waiting || saving" @click="groupThread(null)">Use automatic grouping</button>
      </div>
    </template>
    <details v-if="db.account" class="layout-options">
      <summary>{{ several ? 'Edit labels and grouping' : 'Group with another entry or label this part' }}</summary>
      <small>These choices apply on this device. Each copy keeps its launcher, saves and play history. Account pages and ratings stay separate.</small>
      <form v-if="selected" class="toolbar" @submit.prevent="label(partName.trim() || null)">
        <label>Part label
          <input v-model="partName" maxlength="100" :disabled="waiting || saving" placeholder="Use detected label">
        </label>
        <button type="submit" :disabled="!dirty || saving || waiting">Save label</button>
        <button v-if="dirty" type="button" class="quiet" :disabled="saving" @click="resetLabel">Discard label edit</button>
        <button v-else-if="selected.partView?.label" type="button" class="quiet" :disabled="saving" @click="label(null)">Use detected label</button>
      </form>
      <div class="toolbar">
        <button v-if="family?.grouped && !family.confirmedThread && (!family.thread || family.games.length > 2)" type="button"
          :disabled="dirty || waiting || saving" @click="split">Show this entry separately</button>
        <button v-if="hasOverride" type="button" :disabled="dirty || waiting || saving" @click="automatic">Restore automatic grouping</button>
      </div>
      <form class="toolbar" @submit.prevent="groupWith">
        <label>Group with
          <input v-model="filter" placeholder="Title or folder" :disabled="dirty || saving || waiting" type="search">
        </label>
        <select v-if="filter" v-model="target" aria-label="Entry to group with" :disabled="saving">
          <option value="">{{ candidates.length ? 'Choose an entry' : 'No other installed entry found' }}</option>
          <option v-for="game in candidates" :key="game.id" :value="game.id">
            {{ displayName(game) }} · {{ game.version || 'Unknown version' }} · {{ game.engine }}
          </option>
        </select>
        <button type="submit" :disabled="!target || dirty || saving || waiting">Group these entries</button>
      </form>
      <p v-if="target">This brings both entries and any related parts together in the Library.</p>
    </details>
    <div v-if="message || undo.length" class="toolbar">
      <small role="status">{{ message }}</small>
      <button v-if="undo.length" class="quiet" type="button" :disabled="dirty || saving || waiting"
        @click="save(undo,'Previous selection restored.',true)">Undo last change</button>
    </div>
    <p v-if="error" role="alert">{{ error }}</p>
  </section>
</template>
<style scoped>
.part-picker { min-width:0; }
h2 { margin:0; }
.variants { display:flex; flex-wrap:wrap; gap:.45rem; margin:.6rem 0; }
.variants button, .path { overflow-wrap:anywhere; white-space:normal; }
.variants button[aria-current=true] { border-color:var(--accent); color:var(--accent); opacity:1; }
.layout-options summary { cursor:pointer; }
.layout-options :is(input,select) { min-width:0; max-width:100%; }
.layout-options .toolbar,.part-picker.panel > .layout-options { margin-top:.6rem; }
.layout-options label { min-width:0; display:flex; flex-direction:column; gap:.2rem; }
</style>
