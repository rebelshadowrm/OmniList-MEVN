<template>
  <TrackingControls v-if="owner" :media="media" :entry="entry" :draft="draft" :total="total"
    :loading="loading" :saving="saving" :load-error="loadError" :dirty="dirty"
    @save="save" @remove="remove" @reset="reset" @status-change="statusChanged">
    <small v-if="message && (error || !dirty)" :role="error ? 'alert' : 'status'">{{ message }}</small>
    <button v-if="loadError" type="button" @click="load">Check list again</button>
  </TrackingControls>
</template>
<script setup>
import {useMediaTracking} from './useMediaTracking'
import TrackingControls from './TrackingControls.vue'
const props = defineProps({edition:{type:Object,required:true}})
const {owner,media,entry,total,draft,loading,saving,loadError,message,error,dirty,
  reset,statusChanged,load,save,remove} = useMediaTracking(props)
</script>
