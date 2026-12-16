<script setup lang="ts">
import { computed, ref } from "vue";
import { action, useLibrary } from "./library";
const db = useLibrary();
interface Personal {
  rating: number | null;
  state?: string | null;
  status?: string | null;
  playedVersion?: string | null;
  progress?: number | null;
  followed?: number | null;
  collection?: string | null;
  tags?: string[];
  following?: boolean;
}
interface Row {
  entity: string;
  media: string | null;
  title: string;
  local: Personal;
  remote: Personal;
  follow: { followed: boolean } | null;
  collections?: { name: string }[];
  error?: string;
}
const preview = ref<{
    id: string;
    rows: Row[];
    unchanged: number;
  }>(),
  selected = ref<string[]>([]);
const collections = ref(false);
const query = ref(""),
  direction = ref("pull"),
  approve = ref(false);
const results = ref<{ title: string; error?: string }[]>([]);
const rows = computed(
  () =>
    preview.value?.rows
      .filter((r) =>
        r.title
          .toLocaleLowerCase()
          .includes(query.value.trim().toLocaleLowerCase()),
      )
      .slice(0, 150) || [],
);
function inspect() {
  db.run(async () => {
    preview.value = await action("companion_preview", { reset: false });
    selected.value = [];
    approve.value = false;
    results.value = [];
    return "";
  });
}
function apply() {
  db.run(async () => {
    if (!preview.value) return "";
    const response = await action<{
      rows: { title: string; error?: string }[];
    }>("companion_apply", {
      plan: preview.value.id,
      entities: selected.value,
      direction: direction.value,
      publish_collections: collections.value,
    });
    results.value = response.rows;
    preview.value = undefined;
    selected.value = [];
    approve.value = false;
    return (
      response.rows.filter((r) => !r.error).length +
      " account records synchronized."
    );
  });
}
function text(p: Personal) {
  return (
    [
      p?.rating !== null && p?.rating !== undefined ? p.rating + "/10" : null,
      p?.state || p?.status,
      p?.playedVersion,
    ]
      .filter(Boolean)
      .join(" · ") || "—"
  );
}
</script>
<template>
  <section class="panel">
    <h2>Bulk account sync</h2>
    <p>
      Preview ratings, personal status, played versions, follows and
      collections. Companion sync uses the website's change cursor and revision
      checks.
    </p>
    <button :disabled="!db.account || db.busy" @click="inspect">
      Preview account changes
    </button>
    <template v-if="preview"
      ><p>
        {{ preview.rows.length }} changes or unreviewed entries ·
        {{ preview.unchanged }} unchanged
      </p>
      <div class="toolbar">
        <input
          v-model="query"
          type="search"
          placeholder="Filter by title"
        /><button
          @click="
            selected = rows.slice(0, 50).map((r) => r.entity);
            approve = false;
          "
        >
          Select first 50 results</button
        ><button
          @click="
            selected = [];
            approve = false;
          "
        >
          Clear
        </button>
      </div>
      <div class="dense-scroll audit-scroll">
        <table class="dense-table">
          <thead>
            <tr>
              <th></th>
              <th>Game</th>
              <th>Desktop</th>
              <th>OmniList website</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in rows" :key="r.entity">
              <td>
                <input
                  type="checkbox"
                  v-model="selected"
                  :value="r.entity"
                  :aria-label="'Select ' + r.title"
                  @change="approve = false"
                />
              </td>
              <td>{{ r.title }}<small v-if="!r.media"> Website-only</small></td>
              <td>{{ text(r.local) }}</td>
              <td>
                {{ text(r.remote)
                }}<span v-if="r.follow?.followed || r.remote?.following">
                  · Watchlist</span
                >
                <small v-if="r.collections?.length">
                  &middot;
                  {{ r.collections.map((c) => c.name).join(", ") }}</small
                ><small v-if="r.error">{{ r.error }}</small>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="toolbar">
        <select
          v-model="direction"
          aria-label="Sync direction"
          @change="approve = false"
        >
          <option value="pull">Use website values</option>
          <option value="publish">Publish desktop values</option></select
        ><span>{{ selected.length }} selected</span>
      </div>
      <p v-if="direction === 'publish'">
        <label
          ><input type="checkbox" v-model="collections" /> Add the selected
          desktop collection memberships on the website.</label
        >
      </p>
      <p>
        <label
          ><input type="checkbox" v-model="approve" /> Apply the chosen values
          to the selected games.</label
        >
      </p>
      <button
        class="primary"
        :disabled="
          db.busy || !approve || !selected.length || selected.length > 50
        "
        @click="apply"
      >
        Apply selected changes
      </button>
    </template>
    <div v-for="(r, index) in results" :key="index" class="line">
      <span>{{ r.title }}</span
      ><small>{{ r.error || "Synchronized" }}</small>
    </div>
  </section>
</template>
