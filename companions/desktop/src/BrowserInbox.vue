<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from "vue";
import { open } from "@tauri-apps/plugin-dialog";
import { action, displayPath, type Entry, useLibrary } from "./library";
import { findGames, gameFacts, gameSearch, ratingFor, resolvedGame, type Discovery as Row, type GameFacts } from "./gameFilters";
import { suggestMatches } from "./gameMatches";
import GameInboxFilters from "./GameInboxFilters.vue";
import GameEvidence from "./GameEvidence.vue";
import PrivateGame from "./PrivateGame.vue";
import ReleaseDownload from "./ReleaseDownload.vue";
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
type Pending = {id:string;externalId:string;opened:string;state:string;expected?:string;work:{title:string}};
const downloads = ref<Pending[]>([]);
const queued = computed(() => downloads.value.map(record => ({
  ...record, source:rows.value.find(row => row.provider==="F95" && row.externalId===record.externalId),
})));
const path = ref("");
const preview = ref<ImportPreview>();
const filters = ref(gameSearch());
const selected = ref<GameFacts>();
const detail = ref("");
const container = ref<HTMLElement>();
const matchPanel = ref<HTMLElement>();
const group = ref<string[]>([]);
const key = (row: Row) => row.provider + ":" + row.externalId;
const mediaSearch = ref("");
const page = ref(0);
const pageSize = computed(() => filters.value.pageSize);
const byId = computed(() => new Map(db.media.map(game => [game.id, game])));
const copies = computed(() => {
  const grouped = new Map<string, Entry[]>();
  for (const entry of db.entries) {
    if (entry.embeddedIn) continue;
    if (!grouped.has(entry.media)) grouped.set(entry.media, []);
    grouped.get(entry.media)!.push(entry);
  }
  return grouped;
});
const items = computed(() => rows.value.map(row => gameFacts(row, resolvedGame(row,byId.value))));
const current = computed(() => items.value.find(item => key(item.row) === detail.value));
const filtered = computed(() => findGames(items.value,filters.value));
const eligible = computed(() => filtered.value.filter(({row, game}) =>
  !row.cached && row.decision === "pending" && !row.identityConflict && !row.accountMedia &&
  row.exactMedia && row.exactMedia === game?.id));
const visible = computed(() => filtered.value
  .slice(page.value * pageSize.value, (page.value + 1) * pageSize.value)
  .map(item => ({row:item.row, game:item.game, item})));
watch(filters, () => {
  page.value = 0;
  selected.value = undefined;
  group.value = [];
}, {deep:true});
watch(() => filtered.value.length, size => {
  page.value = Math.min(page.value, Math.max(0, Math.ceil(size / pageSize.value) - 1));
});
const games = computed(() => selected.value ?
  suggestMatches(selected.value,db.media,copies.value,mediaSearch.value) : []);
function showDetail(row?: Row) {
  detail.value = row ? key(row) : "";
  nextTick(() => container.value?.scrollIntoView({block:"start"}));
}
function review(item: GameFacts) {
  selected.value = item;
  mediaSearch.value = "";
  nextTick(() => matchPanel.value?.scrollIntoView({block:"nearest"}));
}

async function refresh() {
  const generation = db.accountGeneration;
  const result = await action<Row[]>("game_inbox");
  if (generation !== db.accountGeneration) return;
  selected.value = undefined;
  group.value = [];
  rows.value = result;
  await refreshDownloads();
}
async function refreshDownloads() {
  const generation = db.accountGeneration;
  const records = await action<Pending[]>("release_downloads",{external_id:null});
  if (generation === db.accountGeneration) {
    downloads.value = records.filter(record => ["pending","attached","staging","ready"].includes(record.state));
  }
}
function closeReview(record:Pending) {
  db.run(async() => {
    await action("cancel_release",{pending:record.id});
    await refreshDownloads();
    return "Local review closed. Original ZIPs and extracted files are unchanged.";
  });
}
async function syncInterests() {
  const generation = db.accountGeneration;
  await db.syncAccount(false);
  if (generation === db.accountGeneration) await refresh().catch(error => (db.message = String(error)));
}
onMounted(() => refresh().catch((error) => (db.message = String(error))));
watch(() => db.syncing, syncing => {
  if (!syncing) refresh().catch(error => (db.message = String(error)));
});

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
function confirmGroup() {
  db.run(async () => {
    const generation = db.accountGeneration;
    const chosen = eligible.value.filter(item => group.value.includes(key(item.row)));
    let linked = 0;
    for (const {row} of chosen) {
      if (generation !== db.accountGeneration) return "";
      try {
        await action("browser_decision", {provider:row.provider, external_id:row.externalId,
          decision:"linked",media:row.exactMedia});
        linked++;
      } catch { /* Conflicting or changed IDs remain open for individual review. */ }
    }
    await refresh();
    return linked + " links saved on this PC. " + (chosen.length-linked) + " need individual review.";
  });
}
</script>

<template>
  <section ref="container" class="panel game-inbox">
    <PrivateGame v-if="current" :key="key(current.row)" :item="current" @changed="refresh"
      :copies="current.game ? copies.get(current.game.id) || [] : []"
      @back="showDetail()" @select="emit('select',$event)">
      <ReleaseDownload v-if="current.row.provider === 'F95' && !current.row.identityConflict && !current.row.cached"
        :key="current.row.externalId" :thread="current.row.externalId" :game="current.game"
        :expected="current.latest || current.row.accountInterest?.details?.version" @changed="refresh" />
    </PrivateGame>
    <div v-show="!current">
    <h2>Game inbox</h2>
    <p v-if="db.account && !db.interestCoverage?.complete" role="status">
      Account interests are unconfirmed. Cached pages remain available for reading.
      <template v-if="db.interestCoverage?.cached">
        {{ db.interestCoverage.cached }} previously read interests are waiting for a complete refresh.
      </template>
      Refresh interests and games before deciding a source is missing.
    </p>
    <p>
      Private interests, tracked games and confirmed installations share one searchable view.
      Importing Browser discoveries leaves your account, ratings and files unchanged.
    </p>
    <div class="toolbar">
      <button v-if="db.account" class="primary" :disabled="db.busy || db.syncing" @click="syncInterests">
        {{ db.syncing ? "Refreshing account…" : "Refresh interests and games" }}
      </button>
      <button @click="emit('account')">View OmniList account library</button>
    </div>
    <details v-if="queued.length">
      <summary>Pending downloads · {{ queued.length }}</summary>
      <div class="line" v-for="record in queued" :key="record.id">
        <div>
          <strong>{{ record.work.title }} · {{ record.expected || "Unknown version" }}</strong>
          <small>F95 {{ record.externalId }} · {{ record.state }} · {{ new Date(record.opened).toLocaleString() }}</small>
        </div>
        <button v-if="record.source && !record.source.identityConflict && !record.source.cached"
          @click="showDetail(record.source)">Resume download review</button>
        <template v-else>
          <span>Source unavailable or conflicting. Refresh before attaching a package.</span>
          <button :disabled="db.busy || db.syncing" @click="closeReview(record)">Close review and keep files</button>
        </template>
      </div>
    </details>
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
    <GameEvidence :items="filtered" />
    <GameInboxFilters v-model="filters" />
    <div class="line">
      <small>
        {{ filtered.length }} of {{ rows.length }} unique source IDs ·
        {{ filtered.filter(i => i.row.provider === 'F95').length }} F95 threads ·
        {{ filtered.reduce((n,i) => n + (i.row.localCopies || 0),0) }} confirmed local copies
      </small>
      <select aria-label="Games per page" v-model.number="filters.pageSize">
        <option v-for="size of [1,10,25,50,100]" :key="size" :value="size">{{ size }} per page</option>
      </select>
    </div>
    <details v-if="eligible.length">
      <summary>{{ eligible.length }} exact local IDs available for group review</summary>
      <p>Only matching source IDs appear here. Confirm local links after checking the titles.</p>
      <label class="match" v-for="item of eligible" :key="key(item.row)">
        <input type="checkbox" v-model="group" :value="key(item.row)" :disabled="db.busy"/>
        {{ item.row.provider }} {{ item.row.externalId }} · {{ item.title }} → {{ item.game?.title }}
      </label>
      <div class="toolbar">
        <button @click="group = eligible.map(item => key(item.row))" :disabled="db.busy">Select all exact IDs</button>
        <button @click="confirmGroup" :disabled="db.busy || db.syncing || !group.length">Confirm {{ group.length }} local links</button>
      </div>
    </details>
    <div ref="matchPanel" v-if="selected" class="panel">
      <h3>Link {{ selected.title }}</h3>
      <p>
        Confirm the game that owns {{ selected.row.provider }}
        {{ selected.row.externalId }}. These suggestions use local evidence. Check conflicting IDs individually.
      </p>
      <button @click="showDetail(selected.row)">Review saved page and source</button>
      <input
        v-model="mediaSearch"
        type="search"
        aria-label="Search local games"
        placeholder="Title, developer, ID or F95 URL"
      />
      <p v-if="!games.length">No local matches. Search another alias or defer this item.</p>
      <div class="line" v-for="game in games" :key="game.media">
        <span>{{ game.title }}<small>{{ game.evidence || "Manual search result" }}</small>
          <small v-if="game.threads.length">F95 {{ game.threads.join(', ') }}</small></span>
        <button
          :disabled="db.busy || game.conflict"
          @click="decide(selected!.row, 'linked', game.media)"
        >
          Confirm link
        </button>
      </div>
      <button :disabled="db.busy" @click="decide(selected.row,'dismissed')">Defer on this PC</button>
      <button @click="selected = undefined">Cancel</button>
    </div>
    <p v-if="!visible.length">No discoveries match this view.</p>
    <div
      class="line"
      v-for="{ item, row, game } in visible"
      :data-source="key(row)"
      :key="key(row)"
    >
      <div>
        <strong>{{ item.title }}</strong>
        <small v-if="item.creator || item.tags.length">{{ [item.creator, ...item.tags.slice(0,5)].filter(Boolean).join(' · ') }}</small>
        <small
          ><template v-if="row.watchedImport">Watched import &middot; </template>{{ row.provider }} {{ row.externalId }} ·
          {{
            row.identityConflict
              ? "Conflicting provider links"
              : row.accountMedia
                ? "In your OmniList library"
                : row.exactMedia
              ? "Exact local provider ID"
              : row.candidates.length
                ? "Title or alias candidates"
                : "No linked game"
          }}</small
        >
        <small v-if="row.accountInterest">
          Private account · {{ item.planned ? 'Plan to play' : row.accountInterest.tracking?.status || row.accountInterest.state }}
          · {{ row.accountInterest.verified ? 'Source metadata verified' : 'Source claim awaiting verification' }}
          <template v-if="row.cached"> · Last complete copy</template>
        </small>
        <small v-if="row.decision === 'dismissed'">Dismissed on this device</small>
        <small v-if="row.accountInterest?.privateTracking">Restored private history · {{ item.rating ?? "Unrated" }}
          · {{ item.playedVersion || "Unknown played version" }} · Catalog verification required</small>
        <small v-else-if="row.identityConflict">Review conflicting provider IDs before linking this discovery.</small>
        <template v-else-if="game">
          <small>{{ game.title }} · {{ game.installState }} · {{ game.accountStatus || game.personalState }}
            · {{ game.accountTracked ? 'Account' : 'Local' }} · {{ ratingFor(game) == null ? 'Unrated' : ratingFor(game) + '/10' }}</small>
          <small>Installed {{ item.installedVersion || 'unknown' }} · Played version {{ item.playedVersion || 'unknown' }}
            · Published {{ item.latest || 'unknown' }}
            <template v-if="item.lastPlayed"> · Last played {{ new Date(item.lastPlayed).toLocaleDateString() }}</template>
          </small>
          <small v-if="item.update === true">New release available. Open the game to review the update.</small>
          <small v-else-if="game.updateEvidence?.comparisonReason">{{ game.updateEvidence.comparisonReason }}. Review versions before replacing a copy.</small>
          <details v-if="copies.has(game.id)">
            <summary>Review {{ copies.get(game.id)!.length }} installation records</summary>
            <div v-for="entry in copies.get(game.id)" :key="entry.id">
              <small>{{ entry.available ? 'Installed' : 'Unavailable' }} · {{ entry.version || 'Version unknown' }}</small>
              <small class="path">{{ displayPath(entry.path) }}</small>
            </div>
          </details>
        </template>
        <small v-else-if="row.accountOnly">Saved privately. Open the page to return to its original thread.</small>
        <small v-if="item.suspect">Check captured version {{ item.suspect }} before updating.</small>
        <small v-if="filters.missing && item.missing.length">Missing {{ item.missing.join(', ') }}</small>
      </div>
      <div class="toolbar row-actions">
        <button @click="showDetail(row)">Open saved page</button>
        <button v-if="game" @click="emit('select', game.id)">
          Open game
        </button>
        <template v-if="!row.cached && row.decision === 'pending' && !row.accountMedia">
          <button
            v-if="row.exactMedia && !row.identityConflict"
            :disabled="db.busy"
            @click="decide(row, 'linked', row.exactMedia)"
          >
            Confirm exact link
          </button>
          <button
            v-else-if="!row.identityConflict"
            @click="review(item)"
          >
            Review local matches
          </button>
          <button v-if="!row.identityConflict" :disabled="db.busy" @click="decide(row, 'dismissed')">
            Defer
          </button>
        </template>
        <button v-else-if="!row.accountOnly && row.decision === 'dismissed'" :disabled="db.busy" @click="decide(row, 'pending')">
          Reopen review
        </button>
      </div>
    </div>
    <div v-if="filtered.length > pageSize" class="toolbar">
      <button :disabled="!page" @click="page--">Previous</button>
      <span>Page {{ page + 1 }} of {{ Math.ceil(filtered.length / pageSize) }}</span>
      <button :disabled="(page + 1) * pageSize >= filtered.length" @click="page++">Next</button>
    </div>
    </div>
  </section>
</template>

<style scoped>
.game-inbox { margin: 16px; }
.row-actions { max-width: 42%; justify-content: flex-end; }
.match { display: block; margin-bottom: 7px; }
@media (max-width: 920px) {
  [data-source] { flex-wrap: wrap; }
  .row-actions { max-width: none; justify-content: flex-start; }
}
</style>
