<script setup lang="ts">
import { ref } from "vue";
import { action, useLibrary } from "./library";

const props = defineProps<{ title: string }>();
const db = useLibrary();
const title = ref(props.title);
const developer = ref("");
const provider = ref("");
const providerId = ref("");
const include = ref(false);
const canonicalTitle = ref(props.title);
const canonicalId = ref("");
type Candidate = { omniListId: string; title?: string; developer?: string };
const result = ref<{
  state: string;
  omniListId?: string;
  reference?: { provider: string; externalId: string };
  candidates?: Candidate[];
}>();
const preview = ref<{
  wrapperName: string;
  manifestFile: string;
  manifest: object;
}>();

function resolve() {
  db.run(async () => {
    result.value = undefined;
    preview.value = undefined;
    canonicalId.value = "";
    include.value = false;
    const { items } = await action<{
      items: NonNullable<typeof result.value>[];
    }>("catalog_resolve", {
      origin: db.accountOrigin,
      items: [
        {
          key: "game",
          ...(providerId.value.trim() ? {
            ...(provider.value ? { provider: provider.value } : {}),
            providerId: providerId.value.trim(),
          } : {
            title: title.value.trim(),
            ...(developer.value.trim() ? { developer: developer.value.trim() } : {}),
          }),
        },
      ],
    });
    result.value = items[0];
    return "";
  });
}
function choose(id: string, name?: string) {
  canonicalId.value = id;
  canonicalTitle.value = name || "";
  preview.value = undefined;
}
function inspect() {
  db.run(async () => {
    preview.value = await action("wrapper_preview", {
      canonical_title: canonicalTitle.value.trim(),
      omni_list_id: canonicalId.value,
      provider_aliases:
        include.value && result.value?.reference
          ? [{ provider: result.value.reference.provider, providerId: result.value.reference.externalId }]
          : [],
    });
    return "";
  });
}
</script>

<template>
  <details class="panel">
    <summary>Resolve local catalog identity</summary>
    <p>
      Review the OmniList catalog result before previewing a portable wrapper.
    </p>
    <form class="settings-form" @submit.prevent="resolve">
      <label v-if="!providerId.trim()">Title <input v-model="title" /></label>
      <label v-if="!providerId.trim()">Developer (optional) <input v-model="developer" /></label>
      <label
        >Provider
        <select v-model="provider">
          <option value="">None</option>
          <option value="f95">F95</option>
          <option value="vndb">VNDB</option>
          <option value="itch">itch.io</option>
        </select>
      </label>
      <label>Provider ID or URL <input v-model="providerId" maxlength="2048" /></label>
      <button :disabled="db.busy || !db.account">Resolve identity</button>
    </form>
    <p v-if="result?.state === 'unmatched'">No local catalog match.</p>
    <div class="line" v-if="result?.state === 'exact' && result.omniListId">
      <span>Exact OmniList identity</span>
      <button @click="choose(result.omniListId)">
        Use for wrapper preview
      </button>
    </div>
    <template v-if="result?.state === 'candidates'">
      <p>Review these catalog candidates.</p>
      <div class="line" v-for="row in result.candidates" :key="row.omniListId">
        <span
          >{{ row.title || "Untitled catalog candidate"
          }}<small>{{ row.developer }}</small></span
        >
        <button @click="choose(row.omniListId, row.title)">
          Use for wrapper preview
        </button>
      </div>
    </template>
    <form v-if="canonicalId" class="settings-form" @submit.prevent="inspect">
      <label
        >Canonical wrapper title
        <input
          v-model="canonicalTitle"
          aria-label="Canonical wrapper title"
          required
          @input="preview = undefined"
      /></label>
      <label v-if="result?.reference"
        ><input
          type="checkbox"
          v-model="include"
          @change="preview = undefined"
        />
        Include this provider alias in the portable manifest</label
      >
      <button :disabled="db.busy">Preview wrapper and manifest</button>
    </form>
    <div v-if="preview">
      <p>{{ preview.wrapperName }} / {{ preview.manifestFile }}</p>
      <pre>{{ JSON.stringify(preview.manifest, null, 2) }}</pre>
    </div>
  </details>
</template>
