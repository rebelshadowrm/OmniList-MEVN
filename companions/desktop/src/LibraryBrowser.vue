<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from "vue";
import { action, displayPath, lastPart, type LibraryAction, type Media, useLibrary, published, titleSearchKey } from "./library";
import Cover from "./Cover.vue";
const props = defineProps<{ review: boolean; accountOnly?: boolean; openedTitle?: string }>();
const mode = defineModel<string>("mode", { required: true });
const emit = defineEmits<{ select: [Media, LibraryAction?] }>();
const db = useLibrary();
const menu = shallowRef<{ media: Media; anchor: HTMLElement; x: number; y: number }>();
const menuPanel = ref<HTMLElement>();
const menuEntry = computed(() => {
  const media = menu.value?.media;
  if (!media) return;
  return db.entries.find((entry) => entry.available && entry.id === (media.active || media.installations[0]));
});
const canRevealSaves = computed(() => menuEntry.value && (
  !menuEntry.value.manual.length && menuEntry.value.details.primarySave
));
const installedCount = computed(() => db.media.filter((m) => m.installed).length);
const accountCount = computed(() => db.media.filter((m) => m.accountTracked).length);

async function showMenu(event: MouseEvent | KeyboardEvent, media: Media) {
  const row = event.currentTarget as HTMLElement;
  const anchor = row.matches(".game-title") ? row : row.querySelector<HTMLElement>(".game-title");
  if (!anchor) return;
  event.preventDefault();
  const rect = anchor.getBoundingClientRect();
  const pointer = event instanceof MouseEvent && (event.clientX || event.clientY);
  menu.value = { media, anchor, x: pointer ? event.clientX : rect.left,
    y: pointer ? event.clientY : rect.bottom };
  await nextTick();
  const panel = menuPanel.value;
  if (!panel || !menu.value) return;
  panel.style.left = Math.max(4, Math.min(menu.value.x, window.innerWidth - panel.offsetWidth - 4)) + "px";
  panel.style.top = Math.max(4, Math.min(menu.value.y, window.innerHeight - panel.offsetHeight - 4)) + "px";
  panel.querySelector("button")?.focus();
}
function menuKey(event: KeyboardEvent, media: Media) {
  if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) void showMenu(event, media);
}
function closeMenu(restore: boolean) {
  const anchor = menu.value?.anchor;
  menu.value = undefined;
  if (restore) anchor?.focus();
}
function navigateMenu(event: KeyboardEvent) {
  if (event.key === "Escape" || event.key === "Tab") {
    if (event.key === "Escape") event.preventDefault();
    closeMenu(true);
    return;
  }
  const keys = ["ArrowDown", "ArrowUp", "Home", "End"];
  if (!keys.includes(event.key)) return;
  const buttons = Array.from(menuPanel.value?.querySelectorAll("button") || []);
  const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
  const last = buttons.length - 1;
  const next = event.key === "Home" ? 0 : event.key === "End" ? last :
    event.key === "ArrowDown" ? (current + 1) % buttons.length : (current <= 0 ? last : current - 1);
  event.preventDefault();
  buttons[next]?.focus();
}
function openAction(intent?: LibraryAction) {
  const media = menu.value?.media;
  closeMenu(true);
  if (media) emit("select", media, intent);
}
function reveal(saves: boolean) {
  const installation = menuEntry.value?.id;
  closeMenu(true);
  if (installation) db.run(async () => {
    await action("reveal_installation", { installation, saves });
    return "";
  });
}
const search = ref(""),
  sort = ref("title"),
  descending = ref(false);
const state = ref(""),
  reviewReason = ref(""),
  category = ref(""),
  collection = ref(""),
  development = ref(""),
  version = ref(""),
  engine = ref(""),
  played = ref("");
const include = ref<string[]>([]),
  exclude = ref<string[]>([]);
const quick = ref(props.accountOnly ? "account" : "");
watch(() => props.accountOnly, (on) => {
  if (on) quick.value = "account";
  else if (quick.value === "account") quick.value = "";
});
watch(() => props.review, (review) => {
  if (review && quick.value === "account") quick.value = "";
});
const selected = ref(new Set<string>());
const fields = [
  "Installed",
  "Latest",
  "State",
  "Rating",
  "Last played",
  "Playtime",
] as const;
const labels: Record<string, string> = {
  title: "Title",
  rating: "My rating",
  community: "Community rating",
  date: "Release date",
  played: "Last played",
  seconds: "Playtime",
  copies: "Installations",
  vndbVotes: "VNDB vote count",
  f95Votes: "F95 vote count",
};
const columns = ref<string[]>(
  JSON.parse(
    localStorage.getItem("library-columns") ||
      '["Installed","Latest","State","Rating","Last played"]',
  ),
);
watch(mode, reset);
watch(columns, (c) =>
  localStorage.setItem("library-columns", JSON.stringify(c)),
);
const sources = (m: Media) => m.catalog?.metadata.sources || [];
const tagsFor = (m: Media) => [
  ...new Set([
    ...(m.details?.tags || []),
    ...sources(m).flatMap((s) => s.metadata.tags || []),
  ]),
];
const unique = (items: string[]) =>
  [...new Set(items.filter(Boolean))].sort((a, b) => a.localeCompare(b));
const enginesByTitle = computed(() => {
  const observed = new Map<string, { available: boolean; engines: Set<string> }>();
  for (const entry of db.entries) {
    if (entry.embeddedIn) continue;
    let title = observed.get(entry.media);
    if (!title || (entry.available && !title.available)) {
      title = { available: entry.available, engines: new Set() };
      observed.set(entry.media, title);
    }
    const detected = entry.details.engine;
    if (detected && (entry.available || !title.available)) title.engines.add(detected);
  }
  return observed;
});
const engines = computed(() =>
  unique([...enginesByTitle.value.values()].flatMap((title) => [...title.engines])),
);
const unknownEngine = computed(() =>
  db.media.some((title) => !enginesByTitle.value.get(title.id)?.engines.size),
);
watch([engines, unknownEngine], ([detected, hasUnknown]) => {
  if (engine.value && !detected.includes(engine.value) && !(engine.value === "unknown" && hasUnknown)) {
    engine.value = "";
  }
});
const installationF95Links = computed(() => {
  const threads = new Map<string, Set<string>>();
  for (const entry of db.entries) {
    if (entry.embeddedIn || !entry.available || !entry.f95Work?.id) continue;
    const links = threads.get(entry.media) ?? new Set<string>();
    links.add(entry.f95Work.id);
    threads.set(entry.media, links);
  }
  return threads;
});
function linkedToF95(title: Media) {
  const refs = title.providers.filter((reference) => reference.provider.toLowerCase() === "f95");
  if (refs.length) {
    const ids = new Set(refs.map((reference) => reference.id));
    return ids.size === 1 && /^[1-9]\d{0,15}$/.test(refs[0].id);
  }
  return installationF95Links.value.get(title.id)?.size === 1;
}
const tags = computed(() => unique(db.media.flatMap(tagsFor)));
const categories = computed(() =>
  unique(db.media.map((m) => m.details?.category || "")),
);
const collections = computed(() =>
  unique(
    db.media.flatMap((m) => [
      m.details?.collection || "",
      ...m.syncedCollections,
    ]),
  ),
);
const statuses = computed(() =>
  unique(
    db.media.flatMap((m) => sources(m).map((s) => s.metadata.status || "")),
  ),
);
const reasons = computed(() => unique(db.media.flatMap((m) => m.review)));
const collator = new Intl.Collator(undefined, {
  sensitivity: "base",
  numeric: true,
});
const sortTitle = (name: string) => name.replace(/^[^\p{L}\p{N}]+/u, "") || name;
const compareTitles = (a: string, b: string) =>
  collator.compare(sortTitle(a), sortTitle(b)) || collator.compare(a, b);
const installationNames = computed(() => {
  const key = (path: string) => displayPath(path).replaceAll("\\", "/").replace(/\/+$/, "").toLocaleLowerCase();
  const roots = new Set(db.roots.map(key));
  const names = new Map<string, Set<string>>();
  for (const entry of db.entries) {
    if (entry.embeddedIn) continue;
    const aliases = names.get(entry.media) ?? new Set<string>();
    const parent = displayPath(entry.path).replace(/[\\/][^\\/]+$/, "");
    aliases.add(entry.detectedTitle);
    aliases.add(lastPart(entry.path));
    if (parent !== displayPath(entry.path) && !roots.has(key(parent))) aliases.add(lastPart(parent));
    names.set(entry.media, aliases);
  }
  return names;
});
const value = (m: Media): string | number | null => {
  switch (sort.value) {
    case "rating":
      return m.rating;
    case "community":
      return m.catalog?.metadata.communityRating?.average ?? null;
    case "vndbVotes":
      return (
        sources(m).find((s) => s.source === "VNDB")?.metadata.rating?.count ??
        null
      );
    case "f95Votes":
      return (
        sources(m).find((s) => s.source === "F95")?.metadata.rating?.count ??
        null
      );
    case "date":
      return (
        sources(m).find((s) => s.metadata.releaseDate)?.metadata.releaseDate ??
        null
      );
    case "played":
      return m.lastPlayed;
    case "seconds":
      return m.seconds;
    case "copies":
      return m.installations.length;
    default:
      return m.title;
  }
};
const results = computed(() => {
  const q = titleSearchKey(search.value);
  return db.media
    .filter((m) => {
      if (quick.value === "account" && !m.accountTracked) return false;
      if (quick.value === "unlinked-f95" && linkedToF95(m)) return false;
      if (quick.value === "unlinked-catalog" && (m.catalog || m.providers.length || linkedToF95(m))) return false;
      if (quick.value === "uninstalled" && m.installState !== "uninstalled")
        return false;
      if (quick.value === "rated" && (m.rating ?? 0) < 8) return false;
      if (
        quick.value === "completed" &&
        !["completed", "caught_up"].includes(m.personalState)
      )
        return false;
      if (quick.value === "newer" && m.releaseState !== "newer") return false;
      if (quick.value === "multiple" && m.installations.length < 2)
        return false;
      if (quick.value === "saves" && !m.review.includes("Unresolved saves"))
        return false;
      if (quick.value === "history" && m.installations.length) return false;
      if (
        quick.value === "cleanup" &&
        !(
          m.installed &&
          (m.installations.length > 1 ||
            ["caught_up", "completed"].includes(m.personalState))
        )
      )
        return false;
      if (props.review && !m.review.length) return false;
      if (reviewReason.value && !m.review.includes(reviewReason.value))
        return false;
      const matches = [
        m.title,
        ...m.aliases,
        ...(m.details?.aliases || []),
        ...(installationNames.value.get(m.id) || []),
        ...sources(m).flatMap((s) => [
          s.metadata.title || "",
          ...(s.metadata.aliases || []),
        ]),
      ];
      if (q && !matches.some((t) => titleSearchKey(t).includes(q)))
        return false;
      if (
        (state.value === "installed" && !m.installed) ||
        (state.value === "unavailable" && m.installState !== "unavailable") ||
        (state.value === "update" && !m.update)
      )
        return false;
      if (
        (version.value === "unknown" && m.version) ||
        (version.value === "known" && !m.version)
      )
        return false;
      if (engine.value) {
        const detected = enginesByTitle.value.get(m.id)?.engines;
        if (engine.value === "unknown" ? detected?.size : !detected?.has(engine.value)) return false;
      }
      if (
        (played.value === "played" && !m.lastPlayed) ||
        (played.value === "never" && m.lastPlayed)
      )
        return false;
      if (
        (category.value && m.details?.category !== category.value) ||
        (collection.value &&
          m.details?.collection !== collection.value &&
          !m.syncedCollections.includes(collection.value))
      )
        return false;
      if (
        development.value &&
        !sources(m).some((s) => s.metadata.status === development.value)
      )
        return false;
      const mt = tagsFor(m);
      return (
        include.value.every((t) => mt.includes(t)) &&
        !exclude.value.some((t) => mt.includes(t))
      );
    })
    .sort((a, b) => {
      const x = value(a),
        y = value(b);
      if (x === null || y === null)
        return (
          Number(x === null) - Number(y === null) ||
          compareTitles(a.title, b.title)
        );
      const order =
        typeof x === "number" && typeof y === "number"
          ? x - y
          : sort.value === "title" ? compareTitles(String(x), String(y)) : collator.compare(String(x), String(y));
      return (
        (descending.value ? -order : order) ||
        compareTitles(a.title, b.title)
      );
    });
});
const viewport = ref<HTMLElement>(),
  top = ref(0),
  height = ref(640),
  width = ref(1000);
const gridColumns = computed(() => Math.max(1, Math.floor(width.value / 180)));
const perRow = computed(() => (mode.value === "grid" ? gridColumns.value : 1));
const rowHeight = computed(() =>
  mode.value === "grid" ? 214 : mode.value === "sidebar" ? 49 : 38,
);
const start = computed(() =>
  Math.max(0, Math.floor(top.value / rowHeight.value) - 3),
);
const end = computed(() =>
  Math.min(
    Math.ceil(results.value.length / perRow.value),
    Math.ceil((top.value + height.value) / rowHeight.value) + 3,
  ),
);
const visible = computed(() =>
  results.value.slice(start.value * perRow.value, end.value * perRow.value),
);
const updateVersions = computed(() => {
  const available = new Map(db.entries.filter((entry) => entry.available).map((entry) => [entry.id, entry.version]));
  const updates = new Map<string, { from: string; to: string; label: string }>();
  for (const title of db.media) {
    if (!title.installed || !title.version) continue;
    const local = title.update ? available.get(title.update) : null;
    const published = title.updateEvidence?.newerThanInstalled ? title.updateEvidence.publishedVersion : null;
    const usePublished = published && (title.releaseState === "newer" || !local);
    const to = usePublished ? published : local;
    if (to) updates.set(title.id, {
      from: title.version,
      to,
      label: `Installed ${title.version}. ${usePublished ? "Published update" : "Newer copy on disk"} ${to}`,
    });
  }
  return updates;
});
let observer: ResizeObserver | undefined;
function reset() {
  if (viewport.value) viewport.value.scrollTop = 0;
  top.value = 0;
}
watch(
  [
    search,
    quick,
    sort,
    descending,
    state,
    reviewReason,
    category,
    collection,
    development,
    version,
    engine,
    played,
    include,
    exclude,
    () => props.review,
  ],
  reset,
);
onMounted(() => {
  observer = new ResizeObserver(([entry]) => {
    if (!entry.contentRect.width) return;
    width.value = entry.contentRect.width;
    height.value = entry.contentRect.height;
  });
  if (viewport.value) observer.observe(viewport.value);
});
onUnmounted(() => observer?.disconnect());
function toggle(id: string) {
  const next = new Set(selected.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  selected.value = next;
}
function selectMatches() {
  selected.value = new Set(results.value.map((m) => m.id));
}
function cp(m: Media, field: string) {
  switch (field) {
    case "Installed":
      return m.installed ? m.version || "Unknown version" : "Not installed here";
    case "Latest":
      return (
        published(m)
          .map((s) => s.version)
          .join(" · ") || "—"
      );
    case "State":
      return m.update
        ? "Local update"
        : m.installed
          ? "Installed here"
          : m.savesFound ? "Saves found" : m.accountTracked ? m.accountStatus || "Tracked" : "Unavailable";
    case "Rating":
      return m.rating === null ? "—" : m.rating + "/10";
    case "Last played":
      return m.lastPlayed?.slice(0, 10) || "—";
    default:
      return m.seconds ? Math.round(m.seconds / 60) + " min" : "—";
  }
}
</script>
<template>
  <section class="page library-page">
    <div class="page-heading">
      <div>
        <h1>{{ review ? "Review queue" : "Library" }}</h1>
        <p>
          {{ results.length.toLocaleString() }}
          {{ results.length === 1 ? "game" : "games" }}
          <span v-if="!review"> · {{ accountCount.toLocaleString() }} in OmniList · {{ installedCount.toLocaleString() }} installed here</span>
        </p>
      </div>
      <div class="library-header-actions">
      <slot name="account" />
      <div class="segmented" aria-label="Library layout">
        <button
          v-for="label in ['sidebar', 'table', 'grid']"
          :key="label"
          :aria-pressed="mode === label"
          @click="mode = label"
        >
          {{ label[0].toUpperCase() + label.slice(1) }}
        </button>
      </div>
      </div>
    </div>
    <div class="toolbar">
      <input
        v-model="search"
        type="search"
        placeholder="Search titles and aliases"
        aria-label="Search titles and aliases"
      />
      <select v-model="quick" aria-label="Quick view">
        <option value="">Quick views</option>
        <option v-if="!review" value="account">OmniList account</option>
        <option value="unlinked-f95">Unlinked to F95</option>
        <option value="unlinked-catalog">No catalog link</option>
        <option value="uninstalled">Uninstalled</option>
        <option value="rated">Rating 8 and up</option>
        <option value="completed">Completed or caught up</option>
        <option value="newer">New published release</option>
        <option value="multiple">Multiple copies</option>
        <option value="saves">Unresolved saves</option>
        <option value="history">Save-only history</option>
        <option value="cleanup">Cleanup candidates</option>
      </select>
      <select v-model="sort" aria-label="Sort games">
        <option v-for="(label, key) in labels" :key="key" :value="key">
          {{ label }}
        </option>
      </select>
      <button
        @click="descending = !descending"
        :aria-label="descending ? 'Sort ascending' : 'Sort descending'"
      >
        {{ descending ? "↓" : "↑" }}
      </button>
      <details class="filter">
        <summary>Filters</summary>
        <div class="popout">
          <label
            >Install state
            <select v-model="state">
              <option value="">All games</option>
              <option value="installed">Installed</option>
              <option value="unavailable">Unavailable</option>
              <option value="update">Local update</option>
            </select></label
          >
          <label
            >Review reason
            <select v-model="reviewReason">
              <option value="">Any reason</option>
              <option v-for="r in reasons" :key="r">{{ r }}</option>
            </select></label
          >
          <label
            >Category
            <select v-model="category">
              <option value="">Any category</option>
              <option v-for="r in categories" :key="r">{{ r }}</option>
            </select></label
          >
          <label
            >Collection
            <select v-model="collection">
              <option value="">Any collection</option>
              <option v-for="r in collections" :key="r">{{ r }}</option>
            </select></label
          >
          <label
            >Development
            <select v-model="development">
              <option value="">Any status</option>
              <option v-for="r in statuses" :key="r">{{ r }}</option>
            </select></label
          >
          <label
            >Version
            <select v-model="version">
              <option value="">Any version</option>
              <option value="known">Known</option>
              <option value="unknown">Unknown</option>
            </select></label
          >
          <label
            >Engine
            <select v-model="engine">
              <option value="">Any engine</option>
              <option v-for="detected in engines" :key="detected" :value="detected">{{ detected === "Ren'Py" ? "Ren’Py" : detected }}</option>
              <option v-if="unknownEngine" value="unknown">Unknown engine</option>
            </select></label
          >
          <label
            >Play history
            <select v-model="played">
              <option value="">Any history</option>
              <option value="played">Observed launch</option>
              <option value="never">Never observed</option>
            </select></label
          >
          <label
            >Include tags
            <select
              v-model="include"
              multiple
              :size="Math.min(tags.length + 1, 5)"
            >
              <option v-for="t in tags" :key="t">{{ t }}</option>
            </select></label
          >
          <label
            >Exclude tags
            <select
              v-model="exclude"
              multiple
              :size="Math.min(tags.length + 1, 5)"
            >
              <option v-for="t in tags" :key="t">{{ t }}</option>
            </select></label
          >
        </div>
      </details>
      <details v-if="mode === 'table'" class="filter">
        <summary>Columns</summary>
        <div class="popout column-list">
          <label v-for="field in fields" :key="field"
            ><input type="checkbox" v-model="columns" :value="field" />{{
              field
            }}</label
          >
        </div>
      </details>
    </div>
    <div class="selection">
      <button @click="selectMatches" :disabled="!results.length">
        Select results</button
      ><button @click="selected = new Set()" :disabled="!selected.size">
        Clear</button
      ><span>{{ selected.size }} selected</span
      ><slot
        name="bulk"
        :selected="db.media.filter((m) => selected.has(m.id))"
      />
    </div>
    <slot name="setup" />
    <div
      class="table-head"
      v-if="mode === 'table'"
      :style="{ '--columns': columns.length }"
    >
      <span></span><span>Title</span
      ><span v-for="name in columns" :key="name">{{ name }}</span>
    </div>
    <div
      class="virtual-list"
      ref="viewport"
      @scroll="top = viewport?.scrollTop || 0"
      :class="{ 'sidebar-list': mode === 'sidebar' }"
    >
      <p v-if="!results.length" class="empty">No games match this view.</p>
      <div
        :style="{
          height: Math.ceil(results.length / perRow) * rowHeight + 'px',
          position: 'relative',
        }"
      >
        <div
          :class="mode === 'grid' ? 'grid-rows' : 'row-stack'"
          :style="{
            transform: 'translateY(' + start * rowHeight + 'px)',
            '--grid-columns': gridColumns,
            '--columns': columns.length,
          }"
        >
          <div
            v-for="m in visible"
            :key="m.id"
            class="game-row"
            :class="'layout-' + mode"
            :style="{ height: rowHeight + 'px' }"
            @contextmenu="showMenu($event, m)"
          >
            <input
              type="checkbox"
              :aria-label="'Select ' + m.title"
              :checked="selected.has(m.id)"
              @change="toggle(m.id)"
            />
            <button class="game-title" aria-haspopup="menu" :aria-current="openedTitle === m.id ? 'true' : undefined" @keydown="menuKey($event, m)" @click="emit('select', m)">
              <Cover v-if="mode === 'grid'" :game="m" /><strong
                :title="m.title"
                >{{ m.title }}</strong
              ><small v-if="updateVersions.has(m.id)" class="listing-update"
                :title="updateVersions.get(m.id)?.label" :aria-label="updateVersions.get(m.id)?.label">
                {{ updateVersions.get(m.id)?.from }}
                <span aria-hidden="true">→</span>
                <b>{{ updateVersions.get(m.id)?.to }}</b>
                <span v-if="mode !== 'table' || m.installations.length > 1" class="listing-copy-count">
                  · {{ m.installations.length }} {{ m.installations.length === 1 ? "copy" : "copies" }}
                </span>
              </small><small v-else-if="mode !== 'table'"
                >{{ m.version || "Unknown version" }} ·
                {{ m.installations.length }}
                {{ m.installations.length === 1 ? "copy" : "copies" }}</small
              ><small v-else-if="m.installations.length > 1">{{ m.installations.length }} copies</small
              >
            </button>
            <span
              v-if="mode === 'table'"
              v-for="name in columns"
              :key="name"
              :title="cp(m, name)"
              >{{ cp(m, name) }}</span
            >
            <small v-if="review" class="review-reasons">{{
              m.review.join(" · ")
            }}</small>
          </div>
        </div>
      </div>
    </div>
    <Teleport to="body">
      <div v-if="menu" class="item-menu-layer" @pointerdown.self="closeMenu(false)">
        <div ref="menuPanel" class="item-menu" role="menu" :aria-label="'Actions for ' + menu.media.title" @keydown="navigateMenu">
          <button role="menuitem" tabindex="-1" @click="openAction()">Open details</button>
          <button v-if="menuEntry" role="menuitem" tabindex="-1" @click="openAction('version')">Edit installed version</button>
          <button role="menuitem" tabindex="-1" @click="openAction('category')">Edit categorization</button>
          <button v-if="menuEntry" role="menuitem" tabindex="-1" @click="reveal(false)">Reveal installation folder</button>
          <button v-if="menuEntry || menu.media.savesFound" role="menuitem" tabindex="-1" @click="openAction('saves')">Open save locations</button>
          <button v-if="canRevealSaves" role="menuitem" tabindex="-1" @click="reveal(true)">Reveal main save folder</button>
        </div>
      </div>
    </Teleport>
  </section>
</template>
