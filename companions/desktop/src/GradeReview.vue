<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { action, displayPath, useLibrary } from "./library";
import { matchesGame } from "./gameFilters";
import { gradeCandidates, gradeName, type Grade } from "./gradeReview";

defineProps<{space:(bytes:number) => string}>();
const emit = defineEmits<{ changed: [] }>();
const db = useLibrary();

interface Review {
  review?: string;
  rows: {
    media: string;
    proposed: number;
    previous?: number;
    conflict: boolean;
    unchanged: boolean;
    verified: boolean;
    lastPlay?: string;
    playedVersion?: string;
    status: string;
    bytes: number;
    copies: {id:string; path:string; bytes:number; saves:string[]; version?:string}[];
    error?: string;
  }[];
}
interface Outcome {
  media:string;
  state:"verified" | "review" | "not_sent" | "unchanged";
  error?:string;
}
const labels = {verified:"Saved and verified",review:"Check this game",not_sent:"Skipped",unchanged:"Already saved"};
const query = ref("");
const scope = ref("evidence");
const selected = ref<string[]>([]);
const choices = ref<Record<string,Grade>>({});
const preview = ref<Review>();
const results = ref<Outcome[]>([]);
const allowed = ref<string[]>([]);
const confirmed = ref(false);
const page = ref(0);
const pageSize = 25;
const rows = computed(() => gradeCandidates(db.media,db.entries));
const candidates = computed(() => rows.value.filter(row => row.candidate));
const byId = computed(() => new Map(rows.value.map(row => [row.game.id,row])));
const title = (id:string) => byId.value.get(id)?.game.title || "Game unavailable";
const visible = computed(() => {
  const text = query.value.trim().toLowerCase();
  return (scope.value === "all" ? rows.value : candidates.value).filter(row =>
    row.game.title.toLowerCase().includes(text) ||
    row.copies.some(copy => copy.path.toLowerCase().includes(text)));
});
const showing = computed(() => visible.value.slice(page.value*pageSize,(page.value+1)*pageSize));
const picks = computed(() => selected.value.map(media => ({
  media, rating:choices.value[media] ?? byId.value.get(media)?.grade,
})));
const ready = computed(() => picks.value.length > 0 && picks.value.length <= 25 &&
  picks.value.every(pick => !!pick.rating && byId.value.has(pick.media) && !byId.value.get(pick.media)?.blocked));
const approved = computed(() => ready.value && !!preview.value?.review && confirmed.value &&
  preview.value.rows.every(row => !row.conflict || allowed.value.includes(row.media)));
function resetPreview() {
  preview.value = undefined;
  allowed.value = [];
  confirmed.value = false;
}
function clear() {
  selected.value = [];
  choices.value = {};
  resetPreview();
}
watch([query,scope],() => page.value = 0);
watch(() => db.accountGeneration,() => { clear(); results.value=[]; });
watch(picks, (current,before) => {
  if (JSON.stringify(current) !== JSON.stringify(before)) resetPreview();
});
function review() {
  if (!ready.value) return;
  db.run(async() => {
    resetPreview();
    results.value = [];
    const batch = JSON.stringify(picks.value);
    const checked = await action<Review>("desktop_grades",{picks:picks.value});
    if (batch !== JSON.stringify(picks.value)) return "Selection changed. Preview these grades again.";
    preview.value = checked;
    return checked.review ? "" : "Check the highlighted games before rating.";
  });
}
function apply() {
  if (!approved.value) return;
  db.run(async() => {
    const request = {picks:picks.value, review:preview.value?.review, replacements:allowed.value, approved:true};
    resetPreview();
    const result = await action<{rows:Outcome[]}>("desktop_grades", request);
    results.value = result.rows;
    clear();
    emit("changed");
    return result.rows.some(row => row.state === "review")
      ? "Stopped at the first unverified change. Check the account before retrying."
      : "Account ratings verified. Play history and files are unchanged.";
  });
}
</script>
<template>
  <details class="panel">
    <summary>C/D grade review · {{ candidates.length }} suggested</summary>
    <p>Choose up to 25 games. Only an explicit grade or rating suggests a value.
      Saves may indicate previous activity. Rating a game leaves its play status and files alone.</p>
    <div class="toolbar">
      <input type="search" aria-label="Search game grades" v-model="query" placeholder="Search by title or folder" />
      <select aria-label="Games to grade" v-model="scope">
        <option value="evidence">C/D suggestions</option>
        <option value="all">All installed games</option>
      </select>
      <button :disabled="!page" @click="page--">Previous grades</button>
      <button :disabled="(page+1)*pageSize >= visible.length" @click="page++">Next grades</button>
      <span>{{ visible.length }} games · {{ selected.length }} selected</span>
    </div>
    <p v-if="!visible.length">No matching grades. Choose all installed games to propose one manually.</p>
    <div v-else class="dense-scroll">
      <table class="dense-table">
        <thead><tr><th>Game</th><th>Proposed</th><th>Account</th><th>Play evidence</th><th>Installations and saves</th></tr></thead>
        <tbody>
          <tr v-for="row in showing" :key="row.game.id">
            <td>
              <label><input type="checkbox" v-model="selected" :value="row.game.id"
                :disabled="db.busy || !!row.blocked || (selected.length >= 25 && !selected.includes(row.game.id))" />
                <strong>{{ row.game.title }}</strong></label>
              <small v-if="row.blocked">{{ row.blocked }}</small>
              <small v-if="row.evidence.length">{{ row.evidence.join(" · ") }}</small>
              <small v-if="row.mixed">Conflicting evidence. Pick a grade manually.</small>
            </td>
            <td>
              <select :aria-label="'Grade ' + row.game.title" :disabled="db.busy || !!row.blocked"
                :value="choices[row.game.id] ?? row.grade ?? ''"
                @change="choices[row.game.id] = Number(($event.target as HTMLSelectElement).value) as Grade">
                <option disabled value="">Choose…</option>
                <option value="6">C · 6</option><option value="5">D · 5</option>
              </select>
            </td>
            <td>{{ row.game.accountTracked ? gradeName(row.game.accountRating) : 'Unlinked' }}
              <small v-if="row.game.accountRating != null && (choices[row.game.id] ?? row.grade) &&
                row.game.accountRating !== (choices[row.game.id] ?? row.grade)">Would replace rating</small>
            </td>
            <td>{{ row.game.lastPlayed || (matchesGame(row.game, "unstarted") ? "Unstarted" :
              row.game.savesFound ? "Saves found · play date unknown" : "No recorded date") }}
              <small>Played {{ row.game.accountPlayedVersion || row.game.playedVersion || "unknown" }}</small>
              <small>Latest {{ row.game.updateEvidence?.publishedVersion || "unknown" }}</small>
            </td>
            <td><details><summary>{{ row.copies.length }} copies · {{ row.copies.map(c => c.version || "unknown").join(", ") }}</summary>
              <div v-for="copy in row.copies" :key="copy.id">
                <small class="path">{{ displayPath(copy.path) }}</small>
                <small class="path" v-for="save in copy.saves" :key="save">{{ displayPath(save) }}</small>
                <small v-if="!copy.saves.length">No saves detected</small>
              </div>
            </details></td>
          </tr>
        </tbody>
      </table>
    </div>
    <div class="toolbar">
      <button :disabled="db.busy || !ready" @click="review">Check history and measure selected games</button>
      <button :disabled="db.busy || !selected.length" @click="clear">Clear grade selection</button>
    </div>
    <section v-if="preview">
      <h3>Account changes for {{ db.account }}</h3>
      <article v-for="item in preview.rows" :key="item.media">
        <strong>{{ title(item.media) }}</strong>
        <p v-if="!item.verified">{{ item.error }}</p>
        <template v-else>
          <span> · {{ gradeName(item.previous) }} → {{ gradeName(item.proposed) }}
            {{ item.unchanged ? "(already saved)" : "" }} · {{ item.status }} · {{ space(item.bytes) }} installed</span>
          <p>Last recorded play {{ item.lastPlay || "unknown" }} · Played version {{ item.playedVersion || "unknown" }}</p>
          <details><summary>{{ item.copies.length }} copies and save paths</summary>
            <div v-for="copy in item.copies" :key="copy.id">
              <small class="path">{{ copy.version || "Unknown" }} · {{ space(copy.bytes) }} · {{ displayPath(copy.path) }}</small>
              <small class="path" v-for="save in copy.saves" :key="save">Save folder · {{ displayPath(save) }}</small>
              <small v-if="!copy.saves.length">No saves detected</small>
            </div>
          </details>
          <label v-if="item.conflict">
            <input type="checkbox" v-model="allowed" :value="item.media" @change="confirmed=false" />
            Replace {{ gradeName(item.previous) }} with {{ gradeName(item.proposed) }} for {{ title(item.media) }}
          </label>
        </template>
      </article>
      <div v-if="preview.review" class="toolbar">
        <label><input type="checkbox" v-model="confirmed" /> Apply only the reviewed account ratings</label>
        <button :disabled="db.busy || !approved" @click="apply">Save selected grades</button>
      </div>
    </section>
    <p v-for="outcome in results" :key="outcome.media">
      <strong>{{ title(outcome.media) }}</strong> · {{ labels[outcome.state] }} {{ outcome.error }}
    </p>
  </details>
</template>
