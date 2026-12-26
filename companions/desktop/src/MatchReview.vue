<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { action, lastPart, useLibrary, type Entry, type Media } from "./library";
import { displayName, installationsFor, sharedF95Pages, type Family } from "./workFamilies";
import { confirmedThread, familyMatches, pageMatch, reviewQueue, type ExternalMatch } from "./externalMatches";
import { lookupLabels, lookupState, vndbLabels, vndbState } from "./pageDiagnostics";
import { cluesFor, previewThread, reviewScope, sameListing, type RankedCopy, type Thread } from "./f95Review";
import VndbReview from "./VndbReview.vue";

const props = defineProps<{game: Media; family?: Family; entries: Map<string, Entry>; disabled?:boolean }>();
const emit = defineEmits<{ page: []; review:[copy?: string]; select:[id:string] }>();
const db = useLibrary();
const canCompare = computed(() => {
  const game = props.game;
  return !!db.account && game.installed && game.accountTracked && game.accountEntity && !game.accountPrivatePage &&
    game.accountNeedsDetails && !game.accountProviders?.includes("VNDB") &&
    !game.providers.some(ref => ref.provider.toUpperCase() === "VNDB");
});
const review = computed(() => {
  const family = props.family;
  const members = family?.grouped ? family.games : [props.game];
  const shared = sharedF95Pages(db.media);
  const pages = new Map<string,ExternalMatch>();
  for (const member of members) {
    pages.set(member.id,pageMatch(member,installationsFor(member,props.entries),shared.has(member.id)));
  }
  const here = pages.get(props.game.id);
  if (here?.state === "review") return here;
  if (here?.state !== "unlinked") return;
  if (!family?.grouped) return props.game.installed ? here : undefined;
  const group = familyMatches(pages,new Map([[family.id,family]])).get(props.game.id);
  if (group?.state === "review" && group.target.id === props.game.id) return group;
  return props.game.installed ? here : undefined;
});
const queue = computed(() => review.value && reviewQueue(review.value));
const needsLookup = computed(() => queue.value === "research" || queue.value === "pending");
const heading = computed(() => {
  if (queue.value === "research") return "No match on F95 or VNDB";
  if (queue.value === "pending") return "Lookup incomplete";
  if (queue.value === "single" && review.value?.copy?.f95Reason === "competing_threads")
    return "Check the closest F95 match";
  return review.value?.reason || "Find details on VNDB";
});
const alternatives = computed(() => {
  const task = review.value;
  if (task?.other) return [task.other];
  if (task?.action !== "parts") return [];
  const id = props.game.identity?.id;
  return db.media.filter(item => item.id !== props.game.id && id && item.identity?.id === id &&
    item.accountTracked && item.accountEntity && item.accountEntity !== props.game.accountEntity);
});
const canReconcile = computed(() => props.game.accountNeedsDetails && !props.game.accountThreads?.length &&
  alternatives.value.some(game => game.accountThreads?.includes(props.game.identity?.id || "")));
async function reconcile() {
  const media = props.game.id;
  await db.run(async () => {
    const result = await action<{promoted:number; personalConflicts?:number}>("desktop_link_pages",
      {media:[media],await_f95:false});
    if (result.promoted) return "Installations now share the existing F95 page.";
    return result.personalConflicts
      ? "Compare the two list entries to resolve differences in personal data."
      : "Recheck the match in Library tools.";
  });
}
const copy = computed(() => review.value?.copy ?? (queue.value === "vndb"
  ? installationsFor(props.game,props.entries).find(row => row.available && !row.embeddedIn) : undefined));
const candidate = computed(() => copy.value?.f95Work ?? copy.value?.f95Reference ?? copy.value?.f95ReviewHit);
const file = computed(() => copy.value?.details.fileIdentity);
const listings = computed(() => {
  const ranked = copy.value?.f95Candidates ?? [];
  return candidate.value ? [candidate.value, ...ranked.filter(row => row.id !== candidate.value?.id)] : ranked;
});
const shortlist = computed(() => {
  const ids = copy.value?.f95Choices;
  return ids ? listings.value.filter(row => ids.includes(row.id)) : listings.value;
});
const installed = computed(() => {
  const ids = new Set(listings.value.map(row => row.id));
  const other = new Map<string,Media>();
  if (ids.size) for (const game of db.media) {
    if (game.id === props.game.id || !game.installed) continue;
    const known = new Set(game.accountThreads);
    if (game.identity?.confirmed && game.identity.id) known.add(game.identity.id);
    for (const ref of game.providers ?? []) if (ref.provider.toUpperCase() === "F95") known.add(ref.id);
    for (const id of known) if (ids.has(id) && !other.has(id)) other.set(id,game);
  }
  return other;
});
const visible = computed(() => showAll.value ? listings.value : shortlist.value.slice(0,3));
const canChoose = computed(() => (review.value?.action === "thread" || queue.value === "vndb") && copy.value &&
  !["confirmed_thread", "recorded_link", "bundled_thread", "conflicting_recorded_links"].includes(copy.value.f95Reason || ""));
const showAll = ref(false);
const selected = shallowRef<Thread>();
const chosen = computed(() => canChoose.value ? visible.value.find(item => sameListing(item,selected.value)) : undefined);
const error = ref("");
const saving = ref(false);
let mounted = true;
onUnmounted(() => { mounted = false; });
watch([() => props.game.id, () => copy.value?.id, () => copy.value?.media, () => db.accountGeneration], () => {
  selected.value = undefined;
  showAll.value = false;
  error.value = "";
});

function select(item: Thread) {
  error.value = "";
  selected.value = item;
}

async function openThread(id: string) {
  try { await invoke("f95_open_thread", { id }); }
  catch (e) { error.value = String(e); }
}

type DiscoveryCopy = RankedCopy & {
  media: string;
  reason: string;
  fileIdentity: object | null;
  recordedChoices: string[];
  savedThread: string | null;
  thread: Thread | null;
  candidates: Thread[];
};
async function confirm() {
  const install = copy.value, item = chosen.value;
  if (!install || !item || props.disabled || db.busy || db.updatePending) return;
  const generation = db.accountGeneration, game = props.game.id;
  const active = () => mounted && generation === db.accountGeneration && game === props.game.id &&
    install.id === copy.value?.id && install.media === copy.value.media &&
    sameListing(item, chosen.value) && !db.updatePending;
  const changed = "The listing or installation changed. Select the match again.";
  db.busy = saving.value = true;
  error.value = "";
  try {
    const { rows } = await action<{ rows: DiscoveryCopy[] }>("f95_discovery", {media: [...reviewScope(game,db.media)]});
    if (!active()) return;
    const row = rows.find(row => row.installation === install.id && row.media === install.media);
    if (!row?.fileIdentity || confirmedThread(row) || row.recordedChoices.length ||
      ![row.thread, ...row.candidates].some(listing => sameListing(item, listing))) throw new Error(changed);
    const proof = await previewThread(row.installation, row.evidence, item.id);
    if (!active()) return;
    if (!proof.fromSearch || !sameListing(item, proof.thread)) throw new Error(changed);
    await action("f95_review_thread", {installation: row.installation, evidence: row.evidence,
      reference: item.id, mode: "confirm", reviewToken: proof.reviewToken});
    if (generation !== db.accountGeneration) return;
    selected.value = undefined;
    db.message = "Confirmed F95 #" + item.id + " for " + item.title + " on this PC.";
    await db.refresh(false,[install.media]);
    if (generation === db.accountGeneration && db.account) void db.linkInstalled(false,false);
  } catch (e) {
    if (mounted && generation === db.accountGeneration && game === props.game.id) {
      error.value = e instanceof Error ? e.message : String(e);
      selected.value = undefined;
    }
  } finally {
    saving.value = false;
    if (generation === db.accountGeneration) db.busy = false;
  }
}
</script>
<template>
  <section v-if="review || canCompare" class="panel" aria-label="Match review">
    <h2>{{ heading }}</h2>
    <template v-if="review">
    <p v-if="file?.title || file?.creator"><strong>Game files</strong> · {{ [file.title,file.creator].filter(Boolean).join(" · ") }}</p>
    <p v-else-if="review.copy"><strong>Installation</strong> · {{ review.copy.detectedTitle || review.copy.title }}</p>
    <p v-if="review.copy?.version"><strong>Installed version</strong> · {{ review.copy.version }}</p>
    <p v-if="game.accountThreads?.length"><strong>OmniList</strong> · {{ game.accountThreads.map(id => "F95 #" + id).join(" · ") }}</p>
    <template v-if="needsLookup || queue === 'vndb'">
      <p><strong>F95</strong> · {{ lookupLabels[lookupState(game)] }} · <strong>VNDB</strong> · {{ vndbLabels[vndbState(game)] }}</p>
      <p v-if="copy"><strong>Folder</strong> · {{ lastPart(copy.path) }}<template v-if="copy.launcher"> · {{ lastPart(copy.launcher) }}</template></p>
      <p v-if="queue === 'research'">Check the title screen or credits for another name and the developer. If you find the thread, choose Review F95 matches → Link thread by URL or ID.</p>
      <p v-else-if="queue === 'vndb'">Compare VNDB titles and developers to identify this release. You can also enter a known F95 thread.</p>
      <p v-else-if="game.f95Lookup === 'interrupted'">The search stopped early. In F95 settings, choose Search unresolved again.</p>
    </template>
    <p v-if="canChoose && visible.length">Select the listing for this installation. Open F95 to compare release details or screenshots.</p>
    <p v-for="[id,other] in installed" :key="id">
      Already linked to another installation · F95 #{{ id }}
      <button type="button" @click="emit('select',other.id)">View {{ displayName(other) }}<template v-if="other.version"> · {{ other.version }}</template></button>
    </p>
    <div v-for="item in visible" :key="item.id">
      <div class="comparison">
        <div>
          <strong>F95 #{{ item.id }}</strong> · {{ item.title }} · {{ item.creator || "Developer unknown" }}
          <small>{{ cluesFor(item, review.copy?.f95Candidates) }}</small>
        </div>
        <button type="button" :aria-label="'Open F95 #' + item.id" @click="openThread(item.id)">Open F95 ↗</button>
        <button v-if="canChoose" type="button" :aria-pressed="sameListing(item,selected)"
          :aria-label="'Select F95 #' + item.id + ' · ' + item.title + ' · ' + (item.creator || 'Developer unknown')"
          :disabled="saving || db.updatePending" @click="select(item)">{{ sameListing(item,selected) ? 'Selected' : 'Select' }}</button>
      </div>
      <div v-if="chosen?.id === item.id" class="confirmation">
        <button class="primary" type="button" :aria-label="'Confirm match with F95 #' + item.id"
          :disabled="disabled || db.busy || db.updatePending" @click="confirm">{{ saving ? 'Confirming…' : 'Confirm match' }}</button>
        <small v-if="!saving && (disabled || db.busy) && !db.updatePending">Confirmation is available when the current library task finishes.</small>
      </div>
    </div>
    <button v-if="listings.length > visible.length" type="button" @click="showAll = true">Show all {{ listings.length }} listings</button>
    <p v-for="item in alternatives" :key="item.id">
      <button type="button" @click="emit('select',item.id)">Compare {{ displayName(item) }}<template v-if="item.version"> · {{ item.version }}</template></button>
      <template v-if="item.identity?.id"> F95 #{{ item.identity.id }}</template>
    </p>
    <p v-if="game.vndbLookup === 'review' && !canCompare">Check the developer and edition on the current OmniList page.</p>
    <button v-if="canReconcile" type="button" :disabled="disabled || db.busy || db.updatePending"
      @click="reconcile">Use existing F95 page</button>
    <button v-if="(review.action !== 'page' || queue === 'vndb') && game.installed" type="button"
      :disabled="disabled || db.updatePending" @click="emit('review',review.copy?.id)">Review F95 matches</button>
    <button v-if="game.accountEntity && (review.action !== 'thread' || game.vndbLookup === 'review')" type="button"
      @click="emit('page')">{{ canCompare ? 'Open OmniList page ↗' : 'Compare sources on OmniList ↗' }}</button>
    </template>
    <p v-if="error" role="alert">{{ error }}</p>
    <VndbReview v-if="canCompare" :game="game" :disabled="disabled" />
  </section>
</template>

<style scoped>
.comparison { display: flex; align-items: center; flex-wrap: wrap; gap: .45rem; margin-block: .6rem; }
.comparison > div { flex: 1 1 16rem; overflow-wrap: anywhere; }
.comparison small { display: block; }
.comparison small:empty { display: none; }
.confirmation { text-align: end; margin-block-end: .8rem; }
.confirmation small { display: block; margin-block-start: .45rem; }
</style>
