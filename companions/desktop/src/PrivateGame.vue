<script setup lang="ts">
import { computed, ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { action, displayPath, type Entry, useLibrary } from "./library";
import type { GameFacts } from "./gameFilters";

const props = defineProps<{ item: GameFacts; copies: Entry[] }>();
const emit = defineEmits<{ back: []; select: [string]; changed:[] }>();
const db = useLibrary();
const interest = computed(() => props.item.row.accountInterest);
const details = computed(() => interest.value?.details);
const opened = ref("");
type Proposal = {approval:string;title:string;entity:string;references:{provider:string;externalId:string}[]};
const proposal = ref<Proposal>();
const linkIssue = ref("");
function reviewLink(approval?:string) {
  const generation = db.accountGeneration;
  const media = props.item.game?.id;
  if (!media || props.item.row.identityConflict || props.item.row.cached) return;
  db.run(async() => {
    proposal.value = undefined;
    linkIssue.value = "";
    try {
      const link = await action<Proposal & {verifiedRevision?:number}>("desktop_review_enrollment",
        {media,approval:approval || null});
      if (generation !== db.accountGeneration || media !== props.item.game?.id) return "";
      if (link.verifiedRevision != null) {
        emit("changed");
        return "Account link verified at revision " + link.verifiedRevision;
      }
      if (!link.references.some(source => source.provider === "F95" && source.externalId === props.item.row.externalId)) {
        linkIssue.value = "The suggested work has a different source. Review its identity before linking.";
        return "";
      }
      proposal.value = link;
    } catch(error) { linkIssue.value = String(error); }
    return "";
  });
}
async function visit(url?: string) {
  try {
    const id = props.item.row.externalId;
    const result = await invoke<string|null>(url ? "open_interest_link" : "open_private_game", { id, url });
    opened.value = result || "Sent to your browser.";
  } catch (error) {
    db.message = String(error);
  }
}
</script>

<template>
  <article class="private-record" aria-label="Saved game">
    <div class="toolbar">
      <button @click="emit('back')">Back to game inbox</button>
      <small>{{ item.row.provider }} {{ item.row.externalId }}</small>
      <small v-if="interest">Private · {{ db.libraryLabel }} · {{ db.account }}</small>
    </div>
    <h1>{{ item.title }}</h1>
    <p>{{ item.creator || "Developer unknown" }}
      <template v-if="details?.capturedAt"> · Captured {{ new Date(details.capturedAt).toLocaleString() }}</template>
    </p>
    <div v-if="item.row.cached" role="status" class="notice">Last complete account copy. Refresh before making changes.</div>
    <div v-if="interest?.privateTracking" role="status" class="notice">
      Restored private history. Its catalog identity is unresolved. This record is read-only and cannot authorize cleanup.
    </div>
    <div v-else-if="item.row.identityConflict" role="status" class="notice">Review conflicting identities before linking this source.</div>
    <div class="tags" v-if="item.tags.length">
      <span v-for="tag in item.tags" :key="tag">{{ tag }}</span>
    </div>
    <p class="description">{{ item.description || "No description captured yet." }}</p>
    <p v-if="item.aliases.length">Also known as {{ item.aliases.join(" · ") }}</p>
    <div class="summary">
      <div>
        <small>Tracking</small>
        <strong>{{ item.game?.accountStatus || interest?.tracking?.status || (item.planned ? "Plan to play" : interest?.state || "Local discovery") }}</strong>
        <small v-if="interest?.tracking?.progress != null">Progress {{ interest.tracking.progress }}</small>
      </div>
      <div>
        <small>Rating</small><strong>{{ item.rating == null ? "Unrated" : item.rating + "/10" }}</strong>
        <small v-if="item.game?.localRating != null">Local {{ item.game.localRating }}/10</small>
      </div>
      <div>
        <small>{{ item.game?.installed ? "Installed here" : "Account installation" }}</small>
        <strong>{{ item.installedVersion || (item.installed === false ? "Uninstalled" : "Unknown") }}</strong>
        <small v-if="interest?.saveOnly">Saves only · installation unknown</small>
        <small v-if="!copies.length && interest?.copies?.length">Reported copies · {{ interest.copies.length }}</small>
        <small v-if="copies.length">{{ copies.filter(c => c.available).length }} available of {{ copies.length }} copies</small>
      </div>
      <div>
        <small>Last version played</small>
        <strong>{{ item.playedVersion || (item.unstarted ? "Unstarted" : "Unknown") }}</strong>
        <small>{{ item.lastPlayed ? new Date(item.lastPlayed).toLocaleString() : "No play date recorded" }}</small>
      </div>
      <div>
        <small>Latest release</small>
        <strong>{{ item.latest || "Unknown" }}</strong>
        <small>{{ item.update === true ? "Has update" : item.update === false ? "No update" : "Update unknown" }}</small>
        <small v-if="interest?.checkedAt">Checked {{ new Date(interest.checkedAt).toLocaleDateString() }}
          {{ interest.freshness === 'stale' ? '· stale' : '' }}</small>
      </div>
    </div>
    <p v-if="item.suspect">Captured version {{ item.suspect }} needs a release check.</p>
    <p v-else-if="details?.version">Captured version {{ details.version }}</p>
    <div class="toolbar">
      <button v-if="item.game" @click="emit('select',item.game.id)">Open game</button>
      <button v-if="interest && item.row.provider === 'F95'" @click="visit()">View private Website page</button>
    </div>
    <section v-if="db.account && item.game?.installed && !item.game.accountTracked &&
        !item.row.identityConflict && !item.row.cached && item.row.provider === 'F95'" class="panel">
      <h3>Installed on this PC · No account link</h3>
      <p>Check this source against existing catalog games. Adding a game to your account keeps the local files,
        folder grades and saves private.</p>
      <button v-if="!proposal" :disabled="db.busy || db.syncing" @click="reviewLink()">Preview account link</button>
      <template v-else>
        <strong>{{ proposal.title }} · {{ proposal.entity }}</strong>
        <small v-for="source in proposal.references" :key="source.provider + source.externalId">
          {{ source.provider }} {{ source.externalId }}</small>
        <p>Review the exact work. Existing ratings, notes and play history will be preserved.</p>
        <button :disabled="db.busy || db.syncing" @click="reviewLink(proposal.approval)">Link this game to my account</button>
        <button :disabled="db.busy" @click="proposal=undefined">Cancel</button>
      </template>
      <p v-if="linkIssue" role="alert">{{ linkIssue }} You can keep this game as a private interest while the source is unresolved.</p>
    </section>
    <slot />
    <h3>Source links</h3>
    <div class="line" v-for="(url,index) in item.links" :key="url">
      <span class="path">{{ url }}</span>
      <button @click="visit(url)">{{ index === 0 ? "Open thread" : url.includes("#post-") ? "Open saved post" : "Open saved link" }}</button>
    </div>
    <p role="status" v-if="opened" class="path">{{ opened }}</p>
    <div v-if="interest">
      <h3>Private record</h3>
      <small>Record {{ interest.id }} · Revision {{ interest.revision }}</small>
      <small v-if="interest.mediaId">OmniList work {{ interest.mediaId }}</small>
      <small v-if="interest.trackingId">Tracking {{ interest.trackingId }}</small>
      <small>{{ interest.verified ? "Verified source" : "Private source claim" }} · Shared catalog publication requires a separate action.</small>
    </div>
    <div v-if="copies.length">
      <h3>Local copies</h3>
      <div v-for="entry in copies" :key="entry.id" class="line">
        <span class="path">{{ displayPath(entry.path) }}</span>
        <span>{{ entry.available ? "Available" : "Unavailable" }} · {{ entry.version || "Version unknown" }}</span>
      </div>
    </div>
    <p v-if="item.missing.length">Missing {{ item.missing.join(", ") }}. Review the source or update its private Website page.</p>
  </article>
</template>

<style scoped>
.private-record { overflow-wrap: anywhere; }
h1 { margin-top: 20px; font-size: clamp(22px, 3vw, 30px); }
.description { color: var(--foreground); max-width: 78ch; white-space: pre-line; line-height: 1.65; }
.tags, .summary { display: flex; flex-wrap: wrap; gap: 8px; margin: 14px 0; }
.tags span, .summary > div, .notice { background: var(--raised); border-radius: 6px; padding: 5px 9px; }
.summary > div { flex: 1 1 138px; padding: 12px; }
small, strong { display: block; }
strong { font-size: 16px; }
.line button { flex-shrink: 0; }
</style>
