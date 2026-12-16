<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { open } from "@tauri-apps/plugin-dialog";
import {
  action,
  displayPath,
  lastPart,
  published,
  titleSearchKey,
  values,
  useLibrary,
  type Entry,
  type Media,
} from "./library";
import Cover from "./Cover.vue";
import CatalogResolver from "./CatalogResolver.vue";
import ManageInstallation from "./ManageInstallation.vue";
const props = defineProps<{ game: Media; origin: string }>();
const emit = defineEmits<{ back: []; select: [string] }>();
const db = useLibrary();
const tab = ref("Overview"),
  chosen = ref(""),
  grouping = ref(false),
  match = ref(""),
  groupTarget = ref("");
const all = computed(() =>
  db.entries.filter((e) => props.game.installations.includes(e.id)),
);
const history = computed(() =>
  db.entries.filter(
    (e) =>
      props.game.installations.includes(e.id) ||
      props.game.embedded.includes(e.id),
  ),
);
const active = computed(() =>
  all.value.find((e) => e.id === props.game.active),
);
const copies = computed(() => all.value.filter((e) => e.available).length);
const entry = computed(
  () =>
    history.value.find((e) => e.id === chosen.value) ||
    active.value ||
    all.value[0],
);
const newest = computed(() =>
  all.value.find((e) => e.id === props.game.newest),
);
const latest = computed(() => published(props.game));
const personalState = ref(props.game.personalState);
const playedRelease = ref(props.game.playedVersion || "");
const following = ref(props.game.followed);
const recoveryMode = ref("all");
const backupFolder = ref<{ destination: string; available: boolean }>();
watch(tab, async (value) => {
  if (value === "Saves") {
    try { backupFolder.value = await action("save_backup_root", { path: null }); }
    catch { backupFolder.value = undefined; }
  }
});
function saveProgress() {
  if (props.game.accountTracked) {
    run("desktop_tracking", { media: props.game.id, rating: null, status: personalState.value,
      played: playedRelease.value.trim() || null, following: following.value }, "Account progress saved.");
    return;
  }
  run(
    "progress",
    {
      media: props.game.id,
      state: personalState.value,
      played_version: playedRelease.value.trim() || null,
      followed: following.value,
    },
    "Progress saved.",
  );
}
function copyHistorical() {
  run(
    "backup_historical",
    { media: props.game.id },
    "Historical saves verified and backed up.",
  );
}
function importBackup() {
  db.run(async () => {
    const path = await open({ directory: true });
    if (!path) return "";
    await action("import_snapshot", { media: props.game.id, path });
    return "Portable save snapshot verified and attached.";
  });
}
const aliases = ref(props.game.details?.aliases.join(", ") || ""),
  tags = ref(props.game.details?.tags.join(", ") || "");
const collection = ref(props.game.details?.collection || ""),
  category = ref(props.game.details?.category || ""),
  rating = ref(props.game.rating?.toString() || "");
const online = ref<{ id: string; title: { userPreferred: string } }[]>([]),
  catalogQuery = ref(props.game.title);
const preview = ref<{
    snapshotLocation: string;
    defaultRecoveryFolder: string;
    manifest: {
      locations: string[];
      files: { relative: string; location: number; bytes: number }[];
    };
  }>(),
  snapshot = ref("");
const pastLaunches = computed(() =>
  history.value
    .flatMap((item) =>
      item.launches
        .filter(
          (time) => !item.sessions.some((session) => session.started === time),
        )
        .map((time) => ({ time, version: item.version })),
    )
    .sort((a, b) => b.time.localeCompare(a.time)),
);
const rows = computed(() =>
  history.value
    .flatMap((e) => e.sessions.map((s) => ({ ...s, version: e.version })))
    .sort((a, b) => b.started.localeCompare(a.started)),
);
const candidateList = computed(() => {
  const peers = new Map(
    entry.value?.candidates.map((c) => [c.media, c.confidence]),
  );
  return db.media
    .filter(
      (m) =>
        m.id !== props.game.id &&
        [m.title, ...m.aliases].some((t) => titleSearchKey(t).includes(titleSearchKey(match.value))),
    )
    .sort(
      (a, b) =>
        (peers.get(b.id) || 0) - (peers.get(a.id) || 0) ||
        a.title.localeCompare(b.title),
    )
    .slice(0, 50);
});
function run(op: string, fields: Record<string, unknown>, message: string) {
  db.run(async () => {
    await action(op, fields);
    return message;
  });
}
function dismissCandidate() {
  if (!entry.value) return;
  run(
    "dismiss",
    { installation: entry.value.id, media: groupTarget.value },
    "Installations kept separate.",
  );
  grouping.value = false;
}
function group() {
  if (!entry.value) return;
  const installation = entry.value.id;
  const media = groupTarget.value;
  db.run(async () => {
    await action("link", { installation, media });
    grouping.value = false;
    emit("select", media);
    return "Installation grouped.";
  });
}
function unlink() {
  if (!entry.value) return;
  db.run(async () => {
    const installation = entry.value!.id;
    await action("unlink", { installation });
    await db.refresh();
    const moved = db.entries.find((e) => e.id === installation);
    if (moved) emit("select", moved.media);
    return "Previous grouping restored.";
  });
}
const replacement = ref<{
  id: string;
  from: string;
  to: string;
  currentSaves: string[];
  proposedSaves: string[];
  coverage: string;
  version: string | null;
}>();
function previewReplacement(id: string) {
  db.run(async () => {
    replacement.value = {
      ...(await action<Omit<NonNullable<typeof replacement.value>, "id">>(
        "local_replacement",
        { installation: id, preview: true },
      )),
      id,
    };
    return "";
  });
}
function activateReplacement() {
  db.run(async () => {
    if (!replacement.value) return "";
    const { id, ...expected } = replacement.value;
    await action("local_replacement", {
      installation: id,
      preview: false,
      expected,
    });
    chosen.value = "";
    replacement.value = undefined;
    return "Active version changed after save verification.";
  });
}
function chooseArtwork() {
  db.run(async () => {
    const path = await open({
      filters: [
        { name: "Artwork", extensions: ["jpg", "jpeg", "png", "webp"] },
      ],
    });
    if (!path) return "";
    await action("artwork", { media: props.game.id, path });
    return "Artwork cached locally.";
  });
}
function inspect(id: string) {
  db.run(async () => {
    preview.value = undefined;
    preview.value = await action("preview", { snapshot: id });
    snapshot.value = id;
    return "Snapshot verified.";
  });
}
function recover() {
  db.run(async () => {
    const result = await action<{ recovery: string }>("recover_files", {
      snapshot: snapshot.value,
      mode: recoveryMode.value,
      preview: false,
    });
    return "Recovery copy at " + displayPath(result.recovery);
  });
}
function recoverTo() {
  db.run(async () => {
    const target = await open({ directory: true });
    if (!target) return "";
    const result = await action<{ recovery: string }>("recover_files", {
      snapshot: snapshot.value,
      mode: recoveryMode.value,
      preview: false,
      target,
    });
    return "Recovery copy at " + displayPath(result.recovery);
  });
}
function organize() {
  if (props.game.accountTracked && rating.value !== "" && Number(rating.value) !== props.game.rating) {
    db.run(async () => {
      await action("desktop_tracking", { media: props.game.id, rating: Number(rating.value), status: null, played: null, following: null });
      await action("organize", { media: props.game.id, aliases: values(aliases.value), tags: values(tags.value),
        category: category.value, collection: collection.value, rating: props.game.rating });
      return "Account rating saved.";
    });
    return;
  }
  run(
    "organize",
    {
      media: props.game.id,
      aliases: values(aliases.value),
      tags: values(tags.value),
      category: category.value,
      collection: collection.value,
      rating: rating.value === "" ? null : Number(rating.value),
    },
    "Library details saved.",
  );
}
function searchCatalog() {
  db.run(async () => {
    const result = await action<{ results: typeof online.value }>(
      "catalog_search",
      { origin: props.origin, query: catalogQuery.value },
    );
    online.value = result.results;
    return online.value.length ? "" : "No catalog matches.";
  });
}

</script>
<template>
  <section class="page media-page">
    <button class="quiet" aria-label="Back" @click="emit('back')">
      ← Back
    </button>
    <div class="hero">
      <Cover :game="game" />
      <div class="hero-text">
        <h1>{{ game.title }}</h1>
        <p>
          <template v-if="game.engine">{{ game.engine }} ·</template>
          {{
            game.installed
              ? copies + (copies === 1 ? " installation" : " installations")
              : game.installState === "uninstalled"
                ? "Uninstalled"
                : "Installation unavailable"
          }}
        </p>
        <div class="hero-actions">
          <button
            class="primary play"
            :disabled="!active?.available || !active.launcher || db.busy"
            @click="
              run(
                'launch',
                { installation: active!.id },
                'Game launcher started.',
              )
            "
          >
            ▶ Play</button
          ><button @click="tab = 'Installations'">Manage installations</button>
        </div>
        <div class="hero-stats">
          <span
            ><small>{{
              game.installed ? "Active version" : "Last installed version"
            }}</small
            >{{
              (game.installed ? game.version : game.lastInstalledVersion) ||
              "Unknown"
            }}</span
          ><span
            ><small>Last played</small
            >{{ game.lastPlayed?.slice(0, 10) || "Never observed" }}</span
          ><span
            ><small>Confirmed playtime</small
            >{{
              game.seconds
                ? Math.max(1, Math.round(game.seconds / 60)) + " min"
                : "—"
            }}</span
          >
        </div>
      </div>
    </div>
    <nav class="tabs" aria-label="Game sections">
      <button
        v-for="t in ['Overview', 'Installations', 'Saves', 'History']"
        :key="t"
        :aria-current="tab === t ? 'page' : undefined"
        @click="tab = t"
      >
        {{ t }}
      </button>
    </nav>
    <div class="detail-body">
      <template v-if="tab === 'Overview'">
        <CatalogResolver :key="game.id + db.accountGeneration" :title="game.title" />
        <div class="detail-grid">
          <section class="panel">
            <h2>Release information</h2>
            <dl>
              <dt>
                {{
                  game.installed
                    ? "Active installation"
                    : "Last installed version"
                }}
              </dt>
              <dd>
                {{
                  (game.installed ? game.version : game.lastInstalledVersion) ||
                  "Unknown"
                }}
              </dd>
              <dt>Newest local release</dt>
              <dd>
                {{
                  newest?.version ||
                  (!game.installed
                    ? "No available copy"
                    : copies > 1
                      ? "Ordering uncertain"
                      : "Unknown")
                }}
              </dd>
              <dt>Published releases</dt>
              <dd v-if="!latest.length">Unavailable</dd>
              <dd v-for="p in latest" :key="p.source">
                {{ p.source }} · {{ p.version
                }}<small v-if="p.stale"> · cached</small>
              </dd>
            </dl>
            <p v-if="game.review.length">{{ game.review.join(" · ") }}</p>
          </section>
          <section class="panel">
            <h2>Ratings &amp; sources</h2>
            <p>
              My rating {{ game.rating === null ? "—" : game.rating + "/10" }}
            </p>
            <p v-if="game.catalog?.metadata.communityRating?.average != null">
              OmniList community
              {{ game.catalog.metadata.communityRating.average.toFixed(1) }}/10
              ({{ game.catalog.metadata.communityRating.count }} votes)
            </p>
            <template
              v-for="s in game.catalog?.metadata.sources"
              :key="s.source"
              ><p>
                {{ s.source }} · {{ s.externalId
                }}<template v-if="s.metadata.rating?.average != null">
                  · {{ s.metadata.rating.average }}/{{
                    s.metadata.rating.scale
                  }}
                  ({{ s.metadata.rating.count }} votes)</template
                ><template v-if="s.metadata.status">
                  · {{ s.metadata.status }}</template
                ><template v-if="s.metadata.releaseDate">
                  · {{ s.metadata.releaseDate }}</template
                >
              </p></template
            >
          </section>
        </div>
        <section class="panel">
          <h2>Personal progress</h2>
          <p v-if="game.accountTracked">OmniList account · {{ game.accountStatus || "Status unknown" }}<template v-if="game.accountProgress != null"> · {{ game.accountProgress }}% progress</template></p>
          <p>{{ game.installed ? "Installed here" : "Not installed here" }} · {{ game.savesFound ? "Saves found" : "Save evidence unknown" }}</p>
          <p v-if="game.syncedCollections.length">
            Synced collections &middot; {{ game.syncedCollections.join(", ") }}
          </p>
          <p>
            {{ game.installState }}
            <template v-if="game.lastInstalledVersion">
              &middot; last installed {{ game.lastInstalledVersion }}</template
            >
          </p>
          <form class="settings-form" @submit.prevent="saveProgress">
            <label
              >State
              <select v-model="personalState">
                <option value="unstarted">Unstarted</option>
                <option value="in_progress">In progress</option>
                <option value="caught_up">Caught up</option>
                <option value="completed">Completed</option>
                <option value="dropped">Dropped</option>
                <option value="on_hold">On hold</option>
              </select></label
            >
            <label
              >Played-through release
              <input
                v-model="playedRelease"
                :required="personalState === 'caught_up'"
                maxlength="120"
            /></label>
            <button
              v-if="game.version"
              type="button"
              @click="playedRelease = game.version"
            >
              Use {{ game.version }}
            </button>
            <label
              ><span>Release updates</span
              ><span
                ><input type="checkbox" v-model="following" /> Follow this
                game</span
              ></label
            >
            <button type="submit" :disabled="db.busy">Save progress</button>
          </form>
        </section>
        <details class="panel">
          <summary>Organize this game</summary>
          <form class="settings-form" @submit.prevent="organize">
            <label
              >Aliases
              <input v-model="aliases" placeholder="Comma separated" /></label
            ><label
              >Tags
              <input v-model="tags" placeholder="Comma separated" /></label
            ><label>Collection <input v-model="collection" /></label
            ><label>Category <input v-model="category" /></label
            ><label
              >Personal rating / 10
              <input
                v-model="rating"
                type="number"
                min="0"
                max="10"
                step="0.1" /></label
            ><button type="submit">Save details</button>
          </form>
          <button @click="chooseArtwork">Choose artwork</button>
        </details>
        <details class="panel">
          <summary>OmniList catalog</summary>
          <p
            v-for="s in game.importedSources.filter(
              (s) =>
                !game.providers.some(
                  (p) => p.provider === s.provider && p.id === s.id,
                ),
            )"
            :key="s.provider + s.id"
          >
            {{ s.provider }} {{ s.id }}
            <button
              :disabled="!db.account || db.busy"
              @click="
                run(
                  'follow_source',
                  { provider: s.provider, external_id: s.id, media: game.id },
                  'Exact provider source linked and followed.',
                )
              "
            >
              Link and follow
            </button>
          </p>
          <p v-if="game.companionLinked && !game.catalog">
            <button
              @click="
                run('catalog_refresh', { media: game.id }, 'Catalog refreshed.')
              "
            >
              Check publisher data
            </button>
          </p>
          <p v-if="!origin && !game.catalog">
            Set the OmniList server in Settings.
          </p>
          <form v-if="origin" class="toolbar" @submit.prevent="searchCatalog">
            <input v-model="catalogQuery" aria-label="Catalog title" /><button>
              Search catalog
            </button>
          </form>
          <div v-for="r in online" :key="r.id" class="line">
            <span>{{ r.title.userPreferred }}</span><button
              @click="
                run(
                  'catalog_link',
                  { origin, media: game.id, entity: r.id },
                  'Catalog identity linked.',
                )
              "
            >
              Link catalog entry
            </button>
          </div>
          <template v-if="game.catalog"
            ><p>
              Linked to {{ game.catalog.metadata.title.userPreferred }} · cached
              {{ game.catalog.refreshed }}
            </p>
            <div class="toolbar">
              <button
                @click="
                  run(
                    'catalog_refresh',
                    { media: game.id },
                    'Catalog refreshed.',
                  )
                "
              >
                Refresh metadata</button
              ><button
                v-if="game.catalog.metadata.coverImage?.large"
                @click="
                  run(
                    'catalog_artwork',
                    { media: game.id },
                    'Artwork cached locally.',
                  )
                "
              >
                Cache catalog artwork</button
              >
            </div></template
          >
        </details>
      </template>
      <template v-else-if="tab === 'Installations'">
        <div class="record" v-for="i in all" :key="i.id">
          <button class="quiet" @click="chosen = i.id">
            {{ i.details.engine || "Ren'Py" }} · {{ i.version || "Unknown version" }} · {{ lastPart(i.path) }}
          </button>
          <span class="chip" v-if="i.id === game.active">Active</span
          ><span class="chip" v-if="i.id === game.newest">Newest detected</span
          ><span v-if="!i.available" class="chip">Offline</span>
          <button :disabled="!i.available || !i.launcher || db.busy" @click="run('launch', { installation: i.id }, 'Game launcher started.')">
            Play this copy
          </button>
          <button
            v-if="i.available && i.id !== game.active && (i.details.engine || 'Ren\'Py') === 'Ren\'Py' && (active?.details.engine || 'Ren\'Py') === 'Ren\'Py'"
            @click="previewReplacement(i.id)"
          >
            Preview replacement
          </button>
        </div>
        <section v-if="replacement" class="panel">
          <h2>Review local replacement</h2>
          <p class="path">
            {{ displayPath(replacement.from) }} ?
            {{ displayPath(replacement.to) }}
          </p>
          <p>
            Current save locations will be backed up. Both installations stay
            available.
          </p>
          <p>
            Target saves ?
            {{
              replacement.proposedSaves.map(displayPath).join(", ") ||
              "Unresolved"
            }}
          </p>
          <button class="primary" @click="activateReplacement">
            Back up saves and make active
          </button>
          <button @click="replacement = undefined">Cancel</button>
        </section>
        <section v-if="entry" class="panel">
          <h2>{{ entry.version || "Unknown version" }}</h2>
          <p>
            Installed version evidence ·
            {{ entry.details.versionSource || "Unresolved" }}
            <template v-if="entry.details.versionConfidence === 'probable'">· Unconfirmed</template>
          </p>
          <p v-if="entry.importEvidence">
            Original folder &middot; {{ entry.importEvidence.category }}
            <template v-if="entry.importEvidence.grade">
              &middot; grade {{ entry.importEvidence.grade }}</template
            >
          </p>
          <p class="path">{{ displayPath(entry.path) }}</p>
          <p>
            Launcher ·
            {{
              entry.launcher ? lastPart(entry.launcher) : "Choose a launcher"
            }}
          </p>
          <p
            v-for="v in entry.details.versionEvidence"
            :key="v.source + v.version"
          >
            {{
              v.confidence === "historical"
                ? "Historical version"
                : v.confidence === "engine" ? "Engine version"
                : v.confidence === "template" ? "Template value"
                : v.confidence === "probable" ? "Local hint" : "Installed declaration"
            }}
            · {{ v.version }} · {{ v.source }} · {{ v.confidence }}
          </p>
          <div class="toolbar">
            <button
              @click="
                grouping = true;
                match = '';
                groupTarget = '';
              "
            >
              Group with another game</button
            ><button v-if="entry.canUnlink" @click="unlink">
              Undo grouping
            </button>
          </div>
          <ManageInstallation
            :key="entry.id"
            :entry="entry"
            section="installations"
          />
        </section>
        <details v-if="game.embedded.length">
          <summary>
            {{ game.embedded.length }} embedded platform record(s)
          </summary>
          <p>
            Legacy backup and session history is available in Saves and History.
          </p>
        </details>
      </template>
      <template v-else-if="tab === 'Saves'">
        <section class="panel" v-if="game.historical.length">
          <h2>Historical save directories</h2>
          <button :disabled="db.busy" @click="copyHistorical">
            Back up historical saves
          </button>
          <div v-for="h in game.historical" :key="h.path">
            <strong>{{ h.namespace }}</strong>
            <p class="path">
              {{ displayPath(h.path) }} ?
              {{
                h.evidence.persistent
                  ? "Persistent data observed"
                  : "Save slots observed"
              }}
            </p>
            <p>
              Historical versions ?
              {{
                [...new Set(h.evidence.versions.map((v) => v.version))].join(
                  ", ",
                ) || "Unknown"
              }}
            </p>
          </div>
        </section>
        <select
          v-if="history.length > 1"
          :value="entry?.id"
          aria-label="Select save installation"
          @change="
            chosen = ($event.target as HTMLSelectElement).value;
            preview = undefined;
          "
        >
          <option v-for="i in history" :value="i.id" :key="i.id">
            {{ i.version || "Unknown version" }} ·
            {{ i.embeddedIn ? "Embedded platform history" : lastPart(i.path) }}
          </option>
        </select>
        <section class="panel" v-if="entry">
          <h2>
            {{
              entry.available ? "Save coverage" : "Last observed save locations"
            }}
          </h2>
          <p v-if="entry.available">{{ entry.details.coverage }}</p>
          <p v-if="entry.available && entry.details.playCandidate" class="path">
            Engine-default candidate {{ displayPath(entry.details.playCandidate) }}.
            Select it as a save folder if you have confirmed this game uses it.
          </p>
          <p v-if="!entry.available">
            These paths were recorded before the installation became
            unavailable. Verified snapshots are listed below.
          </p>
          <p v-for="s in entry.details.locations" :key="s.path" class="path">
            {{ displayPath(s.path) }} · {{ s.provenance }}
            <template v-if="s.persistent"
              >· persistent data
              {{ entry.available ? "found" : "previously observed" }}</template
            >
          </p>
          <ManageInstallation
            v-if="entry.available"
            :key="entry.id"
            :entry="entry"
            section="saves"
          />
          <button
            v-if="entry.available && (entry.details.engine || 'Ren\'Py') === 'Ren\'Py'"
            :disabled="
              !entry.available || (!entry.saves.length && !entry.manual.length)
            "
            @click="
              run(
                'backup',
                { installation: entry.id },
                'Verified backup created.',
              )
            "
          >
            Create verified backup
          </button>
          <p v-else-if="entry.available">Save folders for this engine are checked for play evidence. Verified snapshots are currently available for Ren’Py.</p>
        </section>
        <section class="panel">
          <h2>Backups</h2>
          <p>Backups use new snapshots. Recovery puts copies in a new folder and leaves live saves unchanged.</p>
          <p v-if="backupFolder" class="path">Backup destination · {{ displayPath(backupFolder.destination) }}{{ backupFolder.available ? "" : " · unavailable" }}</p>
          <button @click="importBackup">Attach portable snapshot</button>
          <p
            v-if="!entry?.snapshots.length && !game.historicalSnapshots.length"
          >
            No backups yet.
          </p>
          <div
            v-for="s in [
              ...(entry?.snapshots || []),
              ...game.historicalSnapshots,
            ]"
            :key="s.id"
            class="line"
          >
            <span>{{ s.created }} UTC · {{ s.fileCount }} files</span
            ><button @click="inspect(s.id)">Preview recovery</button>
          </div>
          <div v-if="preview">
            <p class="path">Backup stored at · {{ displayPath(preview.snapshotLocation) }}</p>
            <p class="path">Default recovery folder · {{ displayPath(preview.defaultRecoveryFolder) }}</p>
            <ol start="0">
              <li v-for="p in preview.manifest.locations" :key="p">
                {{ displayPath(p) }}
              </li>
            </ol>
            <details>
              <summary>{{ preview.manifest.files.length }} files</summary>
              <ul>
                <li
                  v-for="f in preview.manifest.files"
                  :key="f.location + '/' + f.relative"
                >
                  {{ f.location }}/{{ f.relative }} · {{ f.bytes }} B
                </li>
              </ul>
            </details>
            <div class="toolbar">
              <label
                >Files to recover
                <select v-model="recoveryMode">
                  <option value="all">All save-directory files</option>
                  <option value="slots">Ordinary save files</option>
                  <option value="persistent">Persistent data</option>
                </select></label
              ><button @click="recover">Create recovery copy</button
              ><button @click="recoverTo">Choose recovery folder</button>
            </div>
          </div>
        </section>
      </template>
      <template v-else>
        <section class="panel">
          <h2>Observed sessions</h2>
          <p v-if="!rows.length">No observed sessions.</p>
          <div v-for="s in rows" :key="s.id" class="line">
            <span
              >{{ s.started }} UTC · {{ s.version || "Unknown version" }} ·
              {{ s.seconds === null ? s.state : s.seconds + " sec confirmed" }}
              <small v-if="s.backup">{{
                s.backup.startsWith("Verified ") ? "Verified backup" : s.backup
              }}</small></span
            >
            <button
              v-if="
                ['observer lost', 'launcher ended; game exit unknown'].includes(
                  s.state,
                )
              "
              @click="
                run(
                  'acknowledge_exit',
                  { session: s.id },
                  'Recorded your confirmation.',
                )
              "
            >
              Game closed
            </button>
          </div>
        </section>
        <section class="panel">
          <h2>Observed versions</h2>
          <p>
            {{
              [...new Set(history.flatMap((i) => i.versions))].join(", ") ||
              "Unknown"
            }}
          </p>
          <p v-for="(launch, index) in pastLaunches" :key="index">
            {{ launch.time }} UTC &middot; Launcher started &middot;
            {{ launch.version || "Unknown version" }}
          </p>
        </section>
      </template>
    </div>
    <dialog :open="grouping" v-if="grouping" class="dialog">
      <h2>Group installations</h2>
      <p>Choose the same work to group this copy. Each path, launcher and installed version is kept. You can undo the grouping.</p>
      <input
        v-model="match"
        autofocus
        placeholder="Search candidate titles"
        aria-label="Search candidate titles"
      />
      <div class="candidate-list">
        <label v-for="m in candidateList" :key="m.id" class="line"
          ><input type="radio" v-model="groupTarget" :value="m.id" />
          {{ m.title }} · {{ m.installations.length }}
          {{ m.installations.length === 1 ? "copy" : "copies" }}</label
        >
      </div>
      <div class="toolbar">
        <button @click="grouping = false">Cancel</button
        ><button
          v-if="entry?.candidates.some((c) => c.media === groupTarget)"
          @click="dismissCandidate"
        >
          Keep separate</button
        ><button class="primary" :disabled="!groupTarget" @click="group">
          Confirm grouping
        </button>
      </div>
    </dialog>
  </section>
</template>
