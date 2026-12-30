<template>
  <section class="comparison" aria-label="List comparison">
    <header class="toolbar">
      <div>
        <h2>You and {{ username }}</h2>
        <p>Public entries on either list, including planned titles.</p>
      </div>
      <label>Media
        <select v-model="medium">
          <option value="">All media</option>
          <option v-for="type in available" :key="type" :value="type">{{ categories[type] }}</option>
        </select>
      </label>
      <button type="button" aria-controls="breakdown" :aria-expanded="detailed" @click="detailed = !detailed">
        {{ detailed ? 'Show summary' : 'Detailed report' }}
      </button>
    </header>
    <p v-if="!rows.length" role="status">There are no visible titles to compare.</p>
    <template v-else>
      <div class="cards" aria-live="polite">
        <section class="panel">
          <h3>List overlap</h3>
          <p><strong>{{ stats.overlap }}%</strong> of {{ rows.length }} distinct titles are on both lists</p>
          <div class="track" aria-hidden="true">
            <span v-for="segment in segments" :key="segment.id" :class="segment.id" :style="{flex:segment.count}"/>
          </div>
          <div class="legend">
            <button v-for="segment in segments" :key="segment.id" type="button" :disabled="!segment.count"
                    @click="inspect(segment.id)">
              <i :class="segment.id"/>{{ segment.label }} · {{ segment.count }}
            </button>
          </div>
        </section>
        <section class="panel">
          <h3>Ratings within one point</h3>
          <template v-if="stats.rated">
            <p><strong>{{ stats.close }} / {{ stats.rated }}</strong> titles you both rated</p>
            <div class="track" aria-hidden="true">
              <span class="both" :style="{width:100 * stats.close / stats.rated + '%'}"/>
            </div>
            <p>Average difference <b>{{ stats.gap.toFixed(1) }} / 10</b></p>
          </template>
          <p v-else>{{ stats.both ? 'No shared titles have two ratings yet.' : 'No titles on both lists yet.' }}</p>
        </section>
      </div>
      <section v-if="detailed && stats.rated" class="panel">
        <h3>How you use the rating scale</h3>
        <p>Titles you both rated, grouped by score rounded up. An 8.5 counts in the 9 column.</p>
        <div class="legend"><span><i class="mine"/>You</span><span><i class="theirs"/>{{ username }}</span></div>
        <div class="distribution">
          <div v-for="bin in ratings.bins" :key="bin.label" class="bin"
               :aria-label="binLabel(bin)" :title="binLabel(bin)" role="img">
            <div class="bars" aria-hidden="true">
              <i class="mine" :style="{height:100 * bin.you / ratings.peak + '%'}"/>
              <i class="theirs" :style="{height:100 * bin.them / ratings.peak + '%'}"/>
            </div>
            <small aria-hidden="true">{{ bin.label }}</small>
          </div>
        </div>
        <p class="caption">The tallest bar represents {{ ratings.peak }} {{ ratings.peak === 1 ? 'title' : 'titles' }}.</p>
      </section>
      <section v-if="stats.rated" class="panel">
        <div class="toolbar">
          <div>
            <h3>Where your ratings line up</h3>
            <p>Average gap on a ten-point scale. Shorter bars mean closer ratings.</p>
          </div>
          <label>Group by
            <select v-model="groupBy">
              <option value="tag">Genres and tags</option>
              <option value="creator">Creators</option>
            </select>
          </label>
          <label v-if="detailed">Order
            <select v-model="order">
              <option value="most">Most rated together</option>
              <option value="closest">Closest ratings</option>
              <option value="furthest">Furthest apart</option>
            </select>
          </label>
        </div>
        <p v-if="!ordered.length">No matching groups{{ detailed ? '' : ' with at least three jointly rated titles' }}.
          <button v-if="!detailed" class="inline" type="button" @click="detailed = true">See smaller groups</button>
        </p>
        <template v-else>
          <div class="groups headings">
            <span>{{ groupBy === 'tag' ? 'Genre or tag' : 'Creator' }}</span>
            <span>Rated</span><span>You</span><span :title="username">{{ username }}</span><span>Gap</span>
          </div>
          <button v-for="group in ordered.slice(0,detailed ? limit : 6)" :key="group.id" type="button"
                  class="groups group" @click="inspect('furthest',group.id)">
            <span>{{ group.name }}</span><span>{{ group.count }}</span>
            <span>{{ group.you.toFixed(1) }}</span><span>{{ group.them.toFixed(1) }}</span>
            <span class="gap"><span class="track" aria-hidden="true"><i :style="{width:group.gap * 10 + '%'}"/></span>{{ group.gap.toFixed(1) }}</span>
          </button>
          <button v-if="detailed && ordered.length > limit" class="inline" type="button" @click="limit += 20">More groups</button>
          <p v-if="!detailed" class="caption">Most shared groups with at least three ratings each. Select one to see its titles.</p>
        </template>
      </section>
      <section id="breakdown" ref="breakdown" class="panel">
        <div class="toolbar">
          <h3>{{ detailed ? 'Title comparison' : 'Highlights' }}</h3>
          <label>Show
            <select v-model="mode">
              <option v-if="stats.rated" value="furthest">Biggest differences</option>
              <option v-if="stats.rated" value="closest">Closest ratings</option>
              <option v-for="segment in segments" :key="segment.id" :value="segment.id">{{ segment.label }}</option>
            </select>
          </label>
          <label v-if="detailed">Search titles<input v-model="query" type="search" placeholder="Title"></label>
        </div>
        <button v-if="facet !== null" class="inline" type="button" @click="facet = null">
          {{ report.facets[facet].name }} · Clear filter ×
        </button>
        <p v-if="!matches.length" role="status">No titles match this selection.</p>
        <template v-else>
          <div class="titles headings"><span>Title</span><span>You</span><span :title="username">{{ username }}</span><span>Gap</span></div>
          <div v-for="row in matches.slice(0,detailed ? pageSize : 5)" :key="row.workId || row.ref.key" class="titles title">
            <span>
              <small>{{ categories[row.type] }}</small>
              <RouterLink v-if="link(row)" :to="link(row)">{{ row.title }}</RouterLink>
              <template v-else>{{ row.title }}</template>
            </span>
            <span>{{ score(row.you) }}</span><span>{{ score(row.them) }}</span>
            <span>{{ rated(row) ? difference(row).toFixed(1) : '—' }}</span>
          </div>
          <button v-if="matches.length > (detailed ? pageSize : 5)" class="inline" type="button" @click="showMore">
            Show more · {{ matches.length }} titles
          </button>
          <p class="caption">A dash means absent. Unrated titles count towards overlap only.</p>
        </template>
      </section>
    </template>
  </section>
</template>

<script setup>
import {computed, nextTick, ref, watch} from 'vue'
import {catalogMediaPath, mediaPathForId} from '../../utils/mediaLinks'
import {categories, difference, distribution, groupScores, rated, summary, titles} from './comparison'

const props = defineProps({username:{type:String,required:true}, report:{type:Object,required:true}})
const medium = ref('')
const detailed = ref(false)
const groupBy = ref('tag')
const order = ref('most')
const mode = ref('furthest')
const facet = ref(null)
const query = ref('')
const limit = ref(20)
const pageSize = ref(30)
const breakdown = ref(null)

const available = computed(() => Object.keys(categories).filter(type => props.report.works.some(row => row.type === type)))
const rows = computed(() => props.report.works.filter(row => !medium.value || medium.value === row.type))
const stats = computed(() => summary(rows.value))
const ratings = computed(() => distribution(rows.value))
function binLabel(bin) {
  return 'Above ' + (bin.label - 1) + ' through ' + bin.label + ' · You ' + bin.you + ' · ' + props.username + ' ' + bin.them
}
const segments = computed(() => [
  {id:'mine', label:'Only you', count:stats.value.mine},
  {id:'both', label:'Both', count:stats.value.both},
  {id:'theirs', label:'Only ' + props.username, count:stats.value.theirs},
])
const groups = computed(() => groupScores(rows.value,props.report.facets))
const ordered = computed(() => {
  const sort = detailed.value ? order.value : 'most'
  return groups.value.filter(group => group.type === groupBy.value && (detailed.value || group.count >= 3))
    .sort((a,b) => (sort === 'most' ? 0 : (sort === 'closest' ? 1 : -1) * (a.gap - b.gap))
      || b.count - a.count || a.name.localeCompare(b.name))
})
const matches = computed(() => titles(facet.value === null ? rows.value :
  rows.value.filter(row => row.facets.includes(facet.value)), mode.value, query.value))
function score(value) { return value === undefined ? '—' : value ?? 'Unrated' }
function link(row) { return row.workId ? mediaPathForId(row.type,row.workId) : catalogMediaPath(row.ref) }
async function inspect(selection, id = null) {
  detailed.value = true
  mode.value = selection
  facet.value = id
  query.value = ''
  await nextTick()
  breakdown.value?.scrollIntoView({block:'start'})
}
function showMore() {
  if (detailed.value) pageSize.value += 30
  else detailed.value = true
}
watch(medium, () => {
  query.value = ''
  facet.value = null
  mode.value = stats.value.rated ? 'furthest' : stats.value.both ? 'both' : stats.value.mine ? 'mine' : 'theirs'
}, {immediate:true})
watch(groupBy, () => { facet.value = null })
watch([medium,groupBy,order], () => { limit.value = 20 })
watch([mode,medium,facet,query], () => { pageSize.value = 30 })
watch(detailed, value => {
  if (!value) {
    facet.value = null
    query.value = ''
  }
})
</script>

<style scoped>
.comparison {
  display:grid;
  grid-template-columns:minmax(0,1fr);
  gap:1rem;
  max-width:70rem;
  margin:auto;
  color:var(--clr-text);
  font-variant-numeric:tabular-nums;
  overflow-wrap:anywhere;
}
h2, h3, p {margin:0}
h2 {font-size:1.55rem}
h3 {font-size:1.1rem}
h3 + p, h2 + p, .caption {margin-top:.45rem}
p, label, .headings, .legend {font-size:var(--txt-small);line-height:1.5}
.toolbar, .legend {display:flex;flex-wrap:wrap;align-items:end;gap:.7rem}
.toolbar > :first-child {margin-right:auto}
label {display:grid;gap:.2rem;min-width:0}
button, select, input {
  border:1px solid var(--clr-border);
  border-radius:var(--radius-sm);
  padding:.55rem .75rem;
  color:inherit;
  font:inherit;
  background:var(--clr-bg);
  min-width:0;
  max-width:100%;
}
button,select {cursor:pointer}
button:hover:enabled, button:focus-visible, select:focus-visible, input:focus-visible {outline:2px solid var(--clr-accent-400)}
button:disabled {cursor:default}
.cards {display:grid;grid-template-columns:repeat(auto-fit,minmax(min(23rem,100%),1fr));gap:1rem}
.panel {
  min-width:0;
  padding:clamp(.8rem,2vw,1.45rem);
  border:1px solid var(--clr-border);
  border-radius:var(--radius-sm);
  background:var(--clr-secondary-800-3);
  scroll-margin-top:5rem;
}
strong {display:block;color:var(--clr-accent-400);font-size:2rem;line-height:1.3}
.track {display:flex;background:var(--clr-bg);border-radius:var(--radius-sm);overflow:hidden;height:.8rem}
.panel > .track {margin:.9rem 0 .6rem}
.mine {background:var(--clr-primary-200)}
.both {background:var(--clr-accent-400)}
.theirs {background:var(--clr-secondary-400)}
.legend i {display:inline-block;width:.7rem;height:.7rem;margin-right:.35rem}
.panel > p + .legend {margin-top:.7rem}
.distribution {display:grid;grid-template-columns:repeat(10,minmax(0,1fr));gap:1%;margin-top:1rem}
.bin {text-align:center}
.bars {height:7rem;display:flex;align-items:end;justify-content:center;gap:5%;border-bottom:1px solid var(--clr-border)}
.bars i {width:35%}
.legend button, .inline {background:none;border:0;padding:.2rem 0}
.inline {margin:.6rem 0;color:var(--clr-accent-400)}
.groups,.titles {display:grid;align-items:center;text-align:right;column-gap:.6rem;line-height:1.45}
.groups {grid-template-columns:minmax(0,2fr) 4rem 4rem 5rem minmax(6rem,1fr)}
.titles {grid-template-columns:minmax(0,1fr) 6rem 6rem 4rem}
.groups > :first-child,.titles > :first-child {text-align:left}
.group, .title {border:0;border-radius:0;border-top:1px solid var(--clr-border);background:none;width:100%;padding:.7rem 0}
.group:hover {background:var(--clr-secondary-800-5)}
.gap {display:flex;align-items:center;gap:.5rem;justify-content:flex-end}
.gap .track {flex:1;height:.55rem}
.gap i {background:var(--clr-accent-400)}
.headings {margin-top:1rem;padding-bottom:.4rem;font-weight:600}
.headings span {overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.title small {display:block;font-size:var(--txt-small)}
.title a {color:var(--clr-accent-400)}
@media (max-width:42rem) {
  .toolbar > :first-child {width:100%}
  .titles,.groups {font-size:.8rem;column-gap:.25rem}
  .titles {grid-template-columns:minmax(0,1fr) 3.7rem 3.7rem 2.2rem}
  .groups {grid-template-columns:minmax(0,1fr) 2.5rem 2.1rem 2.4rem 2.1rem}
  .gap .track {display:none}
}
</style>
