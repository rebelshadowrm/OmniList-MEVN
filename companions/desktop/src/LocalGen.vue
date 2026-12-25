<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { open, save } from "@tauri-apps/plugin-dialog";
import { action, useLibrary } from "./library";

type ReviewRow = { media: string; title: string; reason: string; canLink: boolean };
type Preview = { ready: number; rated: number; duplicates: number; installations: number; localGroups: number; accountTracked: number; reusedExact: number; digest: string; review: ReviewRow[] };
type Candidate = { omniListId: string; title?: string; developer?: string };
type CandidateDetail = { entity: string; title: string; refs: { provider: string; externalId: string }[] };
type Source = { provider: string; externalId: string; title?: string };
type Evidence = { files: number; rows: { media: string; confirmed: boolean; sources: Source[] }[] };
type MatchRow = { media: string; state: string; candidates?: Candidate[]; sources?: Source[]; reason?: string };

const db = useLibrary();
const plan = ref<Preview>();
const grades = ref(false);
const message = ref("");
const error = ref("");
const busy = ref(false);
const query = ref("");
const page = ref(0);
const selected = ref<ReviewRow>();
const title = ref("");
const developer = ref("");
const provider = ref("VNDB");
const providerId = ref("");
const candidates = ref<Candidate[]>([]);
const detail = ref<CandidateDetail>();
const checkedReference = ref<Source>();
const referenceMatches = computed(() => !checkedReference.value || detail.value?.refs.some(row =>
  row.provider === checkedReference.value?.provider && row.externalId === checkedReference.value?.externalId));
const evidenceFolder = ref<string>();
const evidence = ref<Evidence>();
const batchMatches = ref<Record<string, MatchRow>>({});
const searchTitles = ref(false);
const matchFilter = ref("all");
const pageSize = 30;
const byMedia = computed(() => new Map(evidence.value?.rows.map(row => [row.media, row])));
const batchable = computed(() => (plan.value?.review ?? []).filter(row =>
  row.canLink && !batchMatches.value[row.media] && (searchTitles.value || byMedia.value.has(row.media)) &&
  row.title.toLocaleLowerCase().includes(query.value.trim().toLocaleLowerCase()),
).sort((a,b) => priority(b.media) - priority(a.media)).slice(0,25));
const verified = computed(() => Object.values(batchMatches.value).filter(row => row.state === "verified").slice(0,25));
const filtered = computed(() => (plan.value?.review ?? []).filter(row => {
  const match = batchMatches.value[row.media];
  return row.title.toLocaleLowerCase().includes(query.value.trim().toLocaleLowerCase()) &&
    (matchFilter.value === "all" || (matchFilter.value === "sources" && byMedia.value.has(row.media)) ||
      (matchFilter.value === "suggestions" && Boolean(match?.candidates?.length)) ||
      (matchFilter.value === "unmatched" && match?.state === "unmatched"));
}).sort((a,b) => priority(b.media) - priority(a.media)));
const rows = computed(() => filtered.value.slice(page.value * pageSize, (page.value + 1) * pageSize));
const priority = (media: string) => byMedia.value.get(media)?.confirmed ? 2 : byMedia.value.has(media) ? 1 : 0;
const matchLabels: Record<string,string> = {
  verified:"Exact match from an existing confirmed provider link",
  candidates:"Candidates need review", unmatched:"No match in the OmniList catalog",
  no_hint:"No eligible provider hint", review_sources:"Review the saved provider hints",
  not_saved:"The verified link could not be saved",
};

async function work(fn: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  message.value = error.value = "";
  try { await fn(); }
  catch (cause) { error.value = String(cause); }
  finally { busy.value = false; }
}

async function reload() {
  plan.value = undefined;
  plan.value = await action<Preview>("localgen_preview", { grades: grades.value });
  await loadEvidence(evidenceFolder.value);
  page.value = 0;
}
onMounted(() => work(reload));

function review(row: ReviewRow) {
  selected.value = row;
  title.value = developer.value = "";
  providerId.value = "";
  candidates.value = batchMatches.value[row.media]?.candidates ?? [];
  detail.value = undefined;
  checkedReference.value = undefined;
  message.value = error.value = "";
}

async function loadEvidence(folder?: string) {
  evidence.value = await action<Evidence>("localgen_evidence", { legacy_dir: folder });
}

function chooseEvidence() {
  return work(async () => {
    const folder = await open({ directory: true, multiple: false });
    if (!folder) return;
    await loadEvidence(folder);
    evidenceFolder.value = folder;
    batchMatches.value = {};
    page.value = 0;
    message.value = "Saved provider hints loaded for this review. The original files stayed on this device.";
  });
}

function batch(apply = false) {
  return work(async () => {
    const rows = apply ? verified.value : batchable.value;
    if (!rows.length) return;
    const result = await action<{ rows: MatchRow[]; saved: number }>("localgen_match", {
      media: rows.map(row => row.media), legacy_dir: evidenceFolder.value,
      titles: !apply && searchTitles.value,
      expected_entities: apply ? Object.fromEntries(verified.value.map(row => [row.media, row.candidates?.[0]?.omniListId])) : {},
    });
    for (const row of result.rows) batchMatches.value[row.media] = row;
    if (apply) {
      await reload();
      message.value = `${result.saved} exact catalog links saved on this device.`;
    } else {
      matchFilter.value = result.rows.some(row => row.candidates?.length) ? "suggestions" : "all";
      page.value = 0;
      message.value = `Checked ${result.rows.length} games. Review suggestions before saving a link.`;
    }
  });
}

function useSource(source: Source) {
  provider.value = source.provider;
  providerId.value = source.externalId;
  return search();
}

async function inspect(entity: string, reference?: Source) {
  detail.value = undefined;
  checkedReference.value = reference;
  detail.value = await action<CandidateDetail>("localgen_inspect", { entity });
}

function search() {
  return work(async () => {
    candidates.value = [];
    detail.value = undefined;
    checkedReference.value = undefined;
    const id = providerId.value.trim();
    const hint = id ? { provider: provider.value, providerId: id } : {
      title: title.value.trim(), ...(developer.value.trim() ? { developer: developer.value.trim() } : {}),
    };
    const result = await action<{ items: (Candidate & { state: string; reference?: Source; candidates?: Candidate[] })[] }>(
      "catalog_resolve", { origin: db.accountOrigin, items: [{ key: "localgen-review", ...hint }] },
    );
    const match = result.items[0];
    checkedReference.value = match?.reference;
    candidates.value = match?.candidates ?? [];
    if (match?.state === "exact" && match.omniListId) await inspect(match.omniListId, match.reference);
    else if (!candidates.value.length) message.value = "No stored OmniList match. Try a known VNDB or F95 ID.";
  });
}

function link() {
  return work(async () => {
    if (!selected.value || !detail.value?.refs.length || !referenceMatches.value) return;
    const chosen = checkedReference.value ?? detail.value.refs[0];
    await action("localgen_link", { media: selected.value.media, entity: detail.value.entity,
      reference: { provider: chosen.provider, providerId: chosen.externalId } });
    selected.value = undefined;
    detail.value = undefined;
    await reload();
    message.value = "Catalog link saved on this device.";
  });
}

function exportFile() {
  return work(async () => {
    if (!plan.value?.ready) return;
    const { digest } = plan.value;
    const generation = db.accountGeneration;
    const path = await save({ defaultPath: "omnilist-avn-local-import.json", filters: [{ name: "LocalGen JSON", extensions: ["json"] }] });
    if (!path || generation !== db.accountGeneration) return;
    const result = await action<{ exported: number }>("localgen_export", { path, digest, grades: grades.value });
    message.value = `${result.exported} linked games saved. On OmniList, choose Settings → Import and export lists → LocalGen to preview the file.`;
  });
}
</script>

<template>
  <section class="panel">
    <h2>LocalGen export</h2>
    <p>Generate a Website import file from scanned games linked to verified VNDB or F95 IDs. Review missing links before exporting.</p>
    <label><input type="checkbox" v-model="grades" :disabled="busy" @change="work(reload)" /> Include folder rating suggestions</label>
    <p v-if="grades">S or _S = 9, A = 8, B = 7, C = 6, D = 5 under VN -Classic, Sandbox, or Hybrid. Existing ratings and conflicting grades receive no folder suggestion.</p>
    <div class="actions">
      <button :disabled="busy" @click="work(reload)">Refresh preview</button>
      <button class="primary" :disabled="busy || !plan?.ready || plan.ready > 3000" @click="exportFile">Save LocalGen JSON</button>
    </div>
    <p v-if="plan">{{ plan.ready }} ready to export · {{ plan.review.length }} need review · {{ plan.duplicates }} linked copies consolidated<span v-if="grades"> · {{ plan.rated }} rating suggestions</span></p>
    <p v-if="plan">{{ plan.installations }} available installations · {{ plan.localGroups }} local title groups · {{ plan.accountTracked }} account-tracked titles in the local cache</p>
    <p v-if="plan?.reusedExact">{{ plan.reusedExact }} local title groups matched by confirmed provider IDs in the saved OmniList catalog.</p>
    <p v-if="plan && plan.ready > 3000">The Website accepts up to 3,000 linked games per file.</p>
    <p v-if="message" role="status">{{ message }}</p>
    <p v-if="error" role="alert">{{ error }}</p>
    <template v-if="plan?.review.length">
      <h3>Needs review</h3>
      <div class="line">
        <span>{{ evidence?.rows.length ?? 0 }} games with saved provider hints<span v-if="evidence?.files"> · {{ evidence.files }} legacy files read</span></span>
        <button :disabled="busy" @click="chooseEvidence">Load LocalGen evidence folder</button>
      </div>
      <p>Desktop checks saved IDs first. Older LocalGen suggestions require confirmation, even when the catalog recognizes the ID.</p>
      <label><input type="checkbox" v-model="searchTitles" :disabled="busy" /> Also send plain game titles to OmniList for suggestions</label>
      <div class="actions">
        <button :disabled="busy || !db.account || !batchable.length" @click="batch()">Check next {{ batchable.length }} {{ batchable.length === 1 ? 'game' : 'games' }}</button>
        <button v-if="verified.length" :disabled="busy" @click="batch(true)">Save {{ verified.length }} verified {{ verified.length === 1 ? 'link' : 'links' }}</button>
        <button v-if="Object.keys(batchMatches).length" :disabled="busy" @click="batchMatches = {}; matchFilter = 'all'; page = 0">Clear lookup results</button>
      </div>
      <label>Find a scanned title <input v-model="query" type="search" @input="page = 0" /></label>
      <label>Show <select v-model="matchFilter" @change="page = 0">
        <option value="all">All games needing review</option><option value="sources">Saved provider hints</option>
        <option value="suggestions">Catalog suggestions</option><option value="unmatched">No catalog match</option>
      </select></label>
      <section v-if="selected" class="panel" aria-label="Review catalog link">
        <h3>Link {{ selected.title }}</h3>
        <form class="settings-form" @submit.prevent="search">
          <label>Provider <select v-model="provider"><option>VNDB</option><option>F95</option></select></label>
          <label>Exact provider ID or URL <input v-model="providerId" maxlength="2048" placeholder="VNDB game or F95 thread" /></label>
          <label v-if="!providerId.trim()">Catalog title <input v-model="title" maxlength="200" /></label>
          <label v-if="!providerId.trim()">Developer (optional) <input v-model="developer" maxlength="160" /></label>
          <button :disabled="busy || (!title.trim() && !providerId.trim())">Find catalog match</button>
          <button type="button" :disabled="busy" @click="selected = undefined">Cancel link</button>
        </form>
        <div class="line" v-for="source in byMedia.get(selected.media)?.sources ?? []" :key="`${source.provider}:${source.externalId}`">
          <span>{{ source.title }} <small>{{ source.provider }} {{ source.externalId }}</small></span>
          <button :disabled="busy" @click="useSource(source)">Check saved ID</button>
        </div>
        <div class="line" v-for="candidate in candidates" :key="candidate.omniListId">
          <span>{{ candidate.title || "Catalog result" }} <small>{{ candidate.developer }}</small></span>
          <button :disabled="busy" @click="work(() => inspect(candidate.omniListId, checkedReference))">Review candidate</button>
        </div>
        <div v-if="detail" class="line">
          <span>{{ detail.title }} <small v-if="detail.refs.length">{{ detail.refs.map(r => `${r.provider} ${r.externalId}`).join(" · ") }}</small><small v-else>No verified VNDB or F95 link.</small></span>
          <small v-if="!referenceMatches">The requested ID is missing from this catalog work. Check the source and try again.</small>
          <button class="primary" :disabled="busy || !detail.refs.length || !referenceMatches" @click="link">Confirm catalog link</button>
        </div>
      </section>
      <div class="line" v-for="row in rows" :key="row.media">
        <span>{{ row.title }} <small>{{ matchLabels[batchMatches[row.media]?.state] || row.reason }}</small>
          <small v-if="batchMatches[row.media]?.reason">{{ batchMatches[row.media].reason }}</small></span>
        <button v-if="row.canLink" :disabled="busy || !db.account" @click="review(row)">Review link</button>
      </div>
      <div v-if="filtered.length > pageSize" class="actions">
        <button :disabled="page === 0" @click="page--">Previous</button>
        <span>Page {{ page + 1 }} of {{ Math.ceil(filtered.length / pageSize) }}</span>
        <button :disabled="(page + 1) * pageSize >= filtered.length" @click="page++">Next</button>
      </div>
    </template>
  </section>
</template>
