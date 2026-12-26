<script setup lang="ts">
import { computed } from "vue";
import { action, useLibrary, type Entry, type Media } from "./library";
import { displayName, installationsFor, sharedF95Pages, type Family } from "./workFamilies";
import { familyMatches, pageMatch, type ExternalMatch } from "./externalMatches";
import { cluesFor, type Thread } from "./f95Review";
import VndbReview from "./VndbReview.vue";

const props = defineProps<{game: Media; family?: Family; entries: Map<string, Entry>; disabled?:boolean }>();
const emit = defineEmits<{ page: []; review:[copy?: string, candidate?: Thread]; select:[id:string] }>();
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
  if (!family?.grouped || here?.state !== "unlinked") return;
  const group = familyMatches(pages,new Map([[family.id,family]])).get(props.game.id);
  if (group?.state === "review" && group.target.id === props.game.id) return group;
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
const candidate = computed(() => review.value?.copy?.f95Work ?? review.value?.copy?.f95Reference ?? review.value?.copy?.f95ReviewHit);
const file = computed(() => review.value?.copy?.details.fileIdentity);
const listings = computed(() => {
  const ranked = review.value?.copy?.f95Candidates ?? [];
  return candidate.value ? [candidate.value, ...ranked.filter(row => row.id !== candidate.value?.id)] : ranked;
});
const canPreview = computed(() => review.value?.action === "thread" && review.value.copy &&
  !["confirmed_thread", "recorded_link", "bundled_thread", "conflicting_recorded_links"].includes(review.value.copy.f95Reason || ""));
function compare({id, title, creator}: Thread) {
  if (canPreview.value) emit("review",review.value?.copy?.id,{id,title,creator});
}
</script>
<template>
  <section v-if="review || canCompare" class="panel" aria-label="Match review">
    <h2>{{ review?.reason || 'Find details on VNDB' }}</h2>
    <template v-if="review">
    <p v-if="file?.title || file?.creator"><strong>Game files</strong> · {{ [file.title,file.creator].filter(Boolean).join(" · ") }}</p>
    <p v-else-if="review.copy"><strong>Installation</strong> · {{ review.copy.detectedTitle || review.copy.title }}</p>
    <p v-if="review.copy?.version"><strong>Installed version</strong> · {{ review.copy.version }}</p>
    <p v-if="game.accountThreads?.length"><strong>OmniList</strong> · {{ game.accountThreads.map(id => "F95 #" + id).join(" · ") }}</p>
    <div v-for="item in listings.slice(0,3)" :key="item.id" class="comparison">
      <div>
        <strong>F95 #{{ item.id }}</strong> · {{ item.title }} · {{ item.creator || "Developer unknown" }}
        <small>{{ cluesFor(item, review.copy?.f95Candidates) }}</small>
      </div>
      <button v-if="canPreview" type="button" :disabled="disabled || db.busy || db.updatePending"
        @click="compare(item)">Preview #{{ item.id }}</button>
    </div>
    <p v-if="listings.length > 3">Review all {{ listings.length }} listings to compare the other matches.</p>
    <p v-for="item in alternatives" :key="item.id">
      <button type="button" @click="emit('select',item.id)">Compare {{ displayName(item) }}<template v-if="item.version"> · {{ item.version }}</template></button>
      <template v-if="item.identity?.id"> F95 #{{ item.identity.id }}</template>
    </p>
    <p v-if="game.vndbLookup === 'review' && !canCompare">Check the developer and edition on the current OmniList page.</p>
    <button v-if="canReconcile" type="button" :disabled="disabled || db.busy || db.updatePending"
      @click="reconcile">Use existing F95 page</button>
    <button v-if="review.action !== 'page' && game.installed" type="button"
      :disabled="disabled || db.updatePending" @click="emit('review',review.copy?.id)">Review F95 matches</button>
    <button v-if="game.accountEntity && (review.action !== 'thread' || game.vndbLookup === 'review')" type="button"
      @click="emit('page')">{{ canCompare ? 'Open OmniList page ↗' : 'Compare sources on OmniList ↗' }}</button>
    </template>
    <VndbReview v-if="canCompare" :game="game" :disabled="disabled" />
  </section>
</template>

<style scoped>
.comparison { display: flex; align-items: center; flex-wrap: wrap; gap: .45rem; margin-block: .6rem; }
.comparison > div { flex: 1 1 16rem; overflow-wrap: anywhere; }
.comparison small { display: block; }
.comparison small:empty { display: none; }
</style>
