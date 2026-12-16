<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { open } from "@tauri-apps/plugin-dialog";
import { action, useLibrary } from "./library";

type Match = { media: string; title: string };
type Row = {
  provider: string;
  externalId: string;
  title: string;
  aliases: string[];
  decision: string;
  exactMedia: string | null;
  accountMedia: string | null;
  identityConflict: boolean;
  media: string | null;
  candidates: Match[];
};
type ImportPreview = {
  records: number;
  added: number;
  existing: number;
  alreadyTracked: number;
  exactProviderMatches: number;
};
const db = useLibrary();
const emit = defineEmits<{ select: [string]; account: [] }>();
const rows = ref<Row[]>([]);
const path = ref("");
const preview = ref<ImportPreview>();
const filter = ref("pending");
const query = ref("");
const selected = ref<Row>();
const mediaSearch = ref("");
const visible = computed(() =>
  rows.value.filter(
    (r) =>
      (filter.value === "all" || r.decision === filter.value) &&
      [r.title, ...r.aliases, r.externalId].some((v) =>
        v.toLowerCase().includes(query.value.trim().toLowerCase()),
      ),
  ),
);
const games = computed(() => {
  const term = mediaSearch.value.trim().toLowerCase();
  if (!term) return selected.value?.candidates || [];
  return db.media
    .filter((m) =>
      [m.title, ...m.aliases, ...(m.details?.aliases || [])].some((t) =>
        t.toLowerCase().includes(term),
      ),
    )
    .slice(0, 15)
    .map((m) => ({ media: m.id, title: m.title }));
});

async function refresh() {
  rows.value = await action("browser_inbox");
}
onMounted(() => refresh().catch((error) => (db.message = String(error))));

function choose() {
  db.run(async () => {
    const picked = await open({
      filters: [{ name: "Browser discovery export", extensions: ["json"] }],
    });
    if (!picked) return "";
    preview.value = undefined;
    path.value = picked;
    preview.value = await action("import_browser", {
      path: picked,
      preview: true,
    });
    return "";
  });
}
function importRows() {
  db.run(async () => {
    const result = await action<ImportPreview>("import_browser", {
      path: path.value,
      preview: false,
    });
    preview.value = undefined;
    await refresh();
    return `${result.added} discoveries added for local review. ${result.alreadyTracked} already in your OmniList library.`;
  });
}
function decide(row: Row, decision: string, media?: string) {
  db.run(async () => {
    await action("browser_decision", {
      provider: row.provider,
      external_id: row.externalId,
      decision,
      media,
    });
    selected.value = undefined;
    await refresh();
    return "Review decision saved.";
  });
}
</script>

<template>
  <section class="panel">
    <h2>Browser discoveries</h2>
    <p>
      Games saved to OmniList from Browser Companion appear in your account
      library. Refresh there to see new saves from any client.
    </p>
    <button class="primary" @click="emit('account')">View OmniList account library</button>
    <h3>Local discovery review</h3>
    <details>
      <summary>Import a Browser export</summary>
      <p>Use an export to review discoveries locally, including ones you have not saved to OmniList.</p>
      <button :disabled="db.busy" @click="choose">Choose Browser export</button>
      <div v-if="preview">
        <p>
          {{ preview.records }} records · {{ preview.added }} new IDs ·
          {{ preview.existing }} already in review ·
          {{ preview.alreadyTracked }} already in your OmniList library
        </p>
        <button class="primary" :disabled="db.busy || !preview.added" @click="importRows">
          Add to review inbox
        </button>
      </div>
    </details>
    <div class="toolbar">
      <input
        type="search"
        v-model="query"
        aria-label="Search Browser discoveries"
        placeholder="Search discoveries"
      />
      <select v-model="filter" aria-label="Discovery decision">
        <option value="pending">Pending review</option>
        <option value="linked">Linked</option>
        <option value="dismissed">Dismissed</option>
        <option value="all">All decisions</option>
      </select>
    </div>
    <div v-if="selected" class="panel">
      <h3>Link {{ selected.title }}</h3>
      <p>
        Confirm the game that owns {{ selected.provider }}
        {{ selected.externalId }}.
      </p>
      <input
        v-model="mediaSearch"
        type="search"
        aria-label="Search local games"
        placeholder="Search local games"
      />
      <div class="line" v-for="game in games" :key="game.media">
        <span>{{ game.title }}</span>
        <button
          :disabled="db.busy"
          @click="decide(selected!, 'linked', game.media)"
        >
          Confirm link
        </button>
      </div>
      <button @click="selected = undefined">Cancel</button>
    </div>
    <p v-if="!visible.length">No discoveries match this view.</p>
    <div
      class="line"
      v-for="row in visible.slice(0, 150)"
      :key="row.provider + ':' + row.externalId"
    >
      <div>
        <strong>{{ row.title }}</strong>
        <small
          >{{ row.provider }} {{ row.externalId }} ·
          {{
            row.identityConflict
              ? "Conflicting provider links"
              : row.accountMedia
                ? "In your OmniList library"
                : row.exactMedia
              ? "Exact local provider ID"
              : row.candidates.length
                ? "Title or alias candidates"
                : "No local match"
          }}</small
        >
      </div>
      <div class="toolbar">
        <button v-if="row.media" @click="emit('select', row.media)">
          Open game
        </button>
        <template v-else-if="row.decision === 'pending'">
          <button v-if="row.accountMedia" @click="emit('select', row.accountMedia)">Open game</button>
          <button
            v-else-if="row.exactMedia"
            :disabled="db.busy"
            @click="decide(row, 'linked', row.exactMedia)"
          >
            Confirm exact link
          </button>
          <button
            v-else-if="!row.identityConflict"
            @click="
              selected = row;
              mediaSearch = '';
            "
          >
            Review local matches
          </button>
          <button :disabled="db.busy" @click="decide(row, 'dismissed')">
            Dismiss
          </button>
        </template>
        <button v-else :disabled="db.busy" @click="decide(row, 'pending')">
          Reopen review
        </button>
      </div>
    </div>
    <p v-if="visible.length > 150">
      Showing 150 of {{ visible.length }}. Search to narrow the results.
    </p>
  </section>
</template>
