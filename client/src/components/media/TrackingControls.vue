<template>
  <form class="tracking" aria-label="My list" @submit.prevent="$emit('save')">
    <small v-if="loading" role="status">Checking list…</small>
    <template v-else-if="!loadError">
      <template v-if="entry">
        <select v-model="draft.status" aria-label="List status" :disabled="saving" @change="$emit('status-change')">
          <option value="planning">{{ plan }}</option>
          <option :value="media.activeStatus">{{ media.activeStatusLabel }}</option>
          <option v-if="game" value="caught-up">Up to date</option>
          <option value="completed">Completed</option>
          <option value="on-hold">On hold</option>
          <option value="dropped">Dropped</option>
          <option v-if="!game" value="repeating">Repeating</option>
          <option value="remove">Remove from list…</option>
        </select>
        <div v-if="draft.status === 'remove'" class="confirm">
          <small>Remove this entry and its saved progress?</small>
          <button type="button" :disabled="saving" @click="$emit('reset')">Cancel</button>
          <button type="button" :disabled="saving" @click="$emit('remove')">Remove</button>
        </div>
        <template v-else>
          <label v-if="!game && media.type !== 'MOVIE'">{{ media.progressLabel }}
            <input v-model.number="draft.progress" type="number" min="0" step="any" :disabled="saving">
            <span>/ {{ total || '?' }}</span>
          </label>
          <label>Rating
            <input v-model.number="draft.rating" type="number" min="0" max="10" step="0.1" placeholder="—" :disabled="saving">
            <span>/ 10</span>
          </label>
          <button v-if="dirty" :disabled="saving">{{ saving ? 'Saving…' : 'Save changes' }}</button>
        </template>
      </template>
      <button v-else class="add" :disabled="saving">{{ saving ? 'Adding…' : 'Add to List' }}</button>
    </template>
    <slot/>
  </form>
</template>
<script setup>
import {computed} from 'vue'
const props=defineProps({media:Object,entry:[Object,Boolean],total:[Number,String],draft:Object,loading:Boolean,saving:Boolean,dirty:Boolean,loadError:Boolean})
defineEmits(['save','remove','reset','status-change'])
const game=computed(()=>props.media.type==='GAME')
const plan=computed(()=>game.value?'Plan to play':props.media.activeStatus==='reading'?'Plan to read':'Plan to watch')
</script>
<style scoped>
.tracking,.confirm {display:grid;gap:.4rem;min-width:0;font-size:var(--txt-small);overflow-wrap:anywhere}
label {display:grid;grid-template-columns:minmax(0,1fr) 4.5rem 5.6ch;align-items:center;gap:.35rem;font-variant-numeric:tabular-nums}
label span {white-space:nowrap}
input,select {color:var(--clr-text);background:var(--clr-bg);border:1px solid var(--clr-border);padding:.25rem;min-width:0;border-radius:var(--radius-sm);width:100%;box-sizing:border-box}
select,.add {max-width:100%;width:calc(100% - 5.6ch - .35rem);font:inherit}
button {width:100%;cursor:pointer;color:var(--clr-btn);background-color:var(--clr-btn-bg);border-radius:var(--radius-sm);padding:.4rem;min-height:2rem}
button:disabled {cursor:wait}
@media(max-width:26rem){label{grid-template-columns:minmax(0,1fr) 5.6ch}label input{grid-column:1}}
</style>
