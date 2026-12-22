<template>
  <section class="flow" aria-label="Game filters">
    <div class="toolbar">
      <label class="stretch">Search games
        <input v-model="filter.query" type="search" placeholder="Title, F95 ID, description or developer" maxlength="250">
      </label>
      <label>Show
        <select v-model="filter.collection">
          <option v-for="[id,label] in views" :value="id" :key="id">{{ label }}</option>
        </select>
      </label>
      <label>Has update
        <select v-model="filter.update"><option v-for="[id,label] in states" :key="id" :value="id">{{ label }}</option></select>
      </label>
      <label>Sort by
        <select v-model="filter.sort">
          <option value="title">Title</option><option value="recent">Recently played</option>
          <option value="oldest">Least recently played</option><option value="rating">Highest rating</option>
          <option value="captured">Newest capture</option><option value="thread">Thread ID</option>
        </select>
      </label>
    </div>
    <div class="toolbar">
      <button v-for="preset in presets" type="button" class="secondary" :key="preset.name" @click="load(preset)">{{ preset.name }}</button>
      <button type="button" class="secondary" @click="reset">Clear filters</button>
      <span v-if="summary" class="muted">{{ summary }}</span>
    </div>
    <details class="panel">
      <summary>More filters &amp; saved searches</summary>
      <div class="flow">
        <div class="fields">
          <label>Include all tags<input v-model="filter.include" maxlength="250" placeholder="strategy, adventure"></label>
          <label>Exclude any tag<input v-model="filter.exclude" maxlength="250" placeholder="horror"></label>
          <label>Installed
            <select v-model="filter.installed"><option v-for="[id,label] in states" :key="id" :value="id">{{ label }}</option></select>
          </label>
          <label>Play activity
            <select v-model="filter.play">
              <option value="any">Any</option><option value="played">Played</option>
              <option value="unstarted">Unstarted</option><option value="unknown">Unknown</option>
            </select>
          </label>
        </div>
        <div class="fields">
          <label>Grade
            <select v-model="filter.rating">
              <option value="any">Any</option><option value="unrated">Unrated</option>
              <option v-for="(grade,i) in ['S','A','B','C','D']" :key="grade" :value="grade">{{ grade }} · {{ 9-i }}/10</option>
            </select>
          </label>
          <label>Minimum rating<input v-model.number="filter.min" type="number" min="0" max="10" step="0.1"></label>
          <label>Maximum rating<input v-model.number="filter.max" type="number" min="0" max="10" step="0.1"></label>
          <label>Last played from<input v-model="filter.after" type="date"></label>
          <label>Through<input v-model="filter.before" type="date"></label>
        </div>
        <p class="muted">Separate tags with commas. Last played uses UTC dates. Unknown updates need fresh, comparable versions.</p>
        <div class="toolbar">
          <label>Saved search name<input v-model.trim="name" maxlength="60" placeholder="My updates"></label>
          <button type="button" :disabled="busy || !name || !!problem" @click="change('save')">
            {{ existing ? 'Replace saved search' : 'Save search' }}
          </button>
          <button v-if="existing" type="button" class="secondary" :disabled="busy" @click="change('remove')">Remove saved search</button>
        </div>
      </div>
    </details>
    <p v-if="problem" role="alert">{{ problem }}</p>
  </section>
</template>

<script setup>
import {ref,computed} from 'vue'
import {defaults} from '../../utils/privateGames'
const props=defineProps({filter:{type:Object,required:true},presets:{type:Array,required:true},busy:Boolean})
const emit=defineEmits(['change'])
const name=ref('')
const existing=computed(()=>props.presets.some(p=>p.name===name.value))
const states=[['any','Any'],['yes','Yes'],['no','No'],['unknown','Unknown']]
const views=[['active','My games'],['planned','Plan to Play'],['tracked','Account tracking'],['unlinked','Installed without tracking'],
  ['missing','Missing details'],['conflict','Conflicting evidence'],['deferred','Deferred'],['removed','Removed interests'],['all','All records']]
const problem=computed(()=>{
  const {min,max,after,before}=props.filter
  if(min!==''&&(min<0||min>10)||max!==''&&(max<0||max>10))return 'Ratings range from 0 through 10.'
  if(min!==''&&max!==''&&min>max||after&&before&&after>before)return 'Reverse the limits to search this range.'
  return ''
})
const summary=computed(()=>{
  const f=props.filter
  return [f.include&&'Includes '+f.include,f.exclude&&'Excludes '+f.exclude,f.installed!=='any'&&'Installed '+f.installed,
    f.play!=='any'&&'Activity '+f.play,f.rating!=='any'&&'Grade '+f.rating,
    (f.min!==''||f.max!=='')&&'Rating '+(f.min===''?0:f.min)+'–'+(f.max===''?10:f.max),
    f.after&&'From '+f.after,f.before&&'Through '+f.before].filter(Boolean).join(' · ')
})
function load(preset) { Object.assign(props.filter,defaults(),preset.criteria); name.value=preset.name }
function reset() { load({name:'',criteria:{}}) }
function change(action) {
  emit('change',{action,filter:{name:name.value,criteria:action==='remove'?{}:{...props.filter}}})
  if(action==='remove')name.value=''
}
</script>

<style scoped>
.toolbar { align-items: end; }
</style>
