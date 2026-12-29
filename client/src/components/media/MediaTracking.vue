<template>
  <form v-if="owner" aria-label="My list" class="tracking" @submit.prevent="save">
    <small v-if="loading" role="status">Checking list…</small>
    <template v-else-if="!loadError">
      <template v-if="entry">
        <select v-model="draft.status" aria-label="List status" :disabled="saving" @change="statusChanged">
          <option value="planning">{{ media.activeStatus === 'reading' ? 'Plan to read' : 'Plan to watch' }}</option>
          <option :value="media.activeStatus">{{ media.activeStatusLabel }}</option>
          <option value="completed">Completed</option>
          <option value="on-hold">On hold</option>
          <option value="dropped">Dropped</option>
          <option value="repeating">Repeating</option>
          <option value="remove">Remove from list…</option>
        </select>
        <div v-if="draft.status === 'remove'" class="confirm">
          <small>Remove this entry and its saved progress?</small>
          <button type="button" :disabled="saving" @click="reset">Cancel</button>
          <button type="button" :disabled="saving" @click="remove">Remove</button>
        </div>
        <template v-else>
          <label v-if="media.type !== 'MOVIE'">{{ media.progressLabel }}
            <input v-model.number="draft.progress" type="number" min="0" step="any" :disabled="saving">
            <span v-if="total">/ {{ total }}</span>
          </label>
          <label>Rating
            <input v-model.number="draft.rating" type="number" min="0" max="10" step="0.1" placeholder="—" :disabled="saving">
            <span>/ 10</span>
          </label>
          <button v-if="dirty" :disabled="saving">{{ saving ? 'Saving…' : 'Save changes' }}</button>
        </template>
      </template>
      <button v-else :disabled="saving">{{ saving ? 'Adding…' : 'Add to List' }}</button>
    </template>
    <small v-if="message && (error || !dirty)" :role="error ? 'alert' : 'status'">{{ message }}</small>
    <button v-if="loadError" type="button" @click="load">Check list again</button>
  </form>
</template>

<script setup>
import {useMediaTracking} from './useMediaTracking'
const props = defineProps({edition:{type:Object,required:true}})
const {owner,media,entry,total,draft,loading,saving,loadError,message,error,dirty,
  reset,statusChanged,load,save,remove} = useMediaTracking(props)
</script>

<style scoped>
.tracking, .confirm { display:grid; gap:.4rem; min-width:0; font-size:var(--txt-small); overflow-wrap:anywhere; }
label { display:flex; flex-wrap:wrap; align-items:center; gap:.25rem; }
input, select { color:var(--clr-text); background:var(--clr-bg); border:1px solid var(--clr-border); padding:.25rem; min-width:0; border-radius:var(--radius-sm); }
input { margin-inline-start:auto; width:4.25rem; max-width:100%; }
select,button { width:100%; max-width:100%; }
button { cursor:pointer; color:var(--clr-btn); background-color:var(--clr-btn-bg); border-radius:var(--radius-sm); padding:.4rem; min-height:2rem; }
button:disabled { cursor:wait; }
</style>
