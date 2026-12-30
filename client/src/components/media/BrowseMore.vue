<template>
  <div ref="sentinel" class="more">
    <button type="button" :disabled="busy" @click="$emit('load')">{{ busy ? 'Loading…' : retry ? 'Retry' : 'Load more' }}</button>
  </div>
</template>

<script setup>
import {ref,onMounted,onBeforeUnmount,watch} from 'vue'
const props=defineProps({busy:Boolean,retry:Boolean,automatic:{type:Boolean,default:true}})
const emit=defineEmits(['load'])
const sentinel=ref()
let observer
function observe(){
  observer?.disconnect()
  if(props.automatic && !props.busy && !props.retry && sentinel.value) observer?.observe(sentinel.value)
}
onMounted(()=>{
  if(typeof IntersectionObserver==='undefined') return
  observer=new IntersectionObserver(entries=>{
    if(props.automatic && entries.some(entry=>entry.isIntersecting) && !props.busy && !props.retry){
      observer.disconnect()
      emit('load')
    }
  },{rootMargin:'300px'})
  observe()
})
watch(()=>[props.busy,props.retry,props.automatic],observe,{flush:'post'})
onBeforeUnmount(()=>observer?.disconnect())
</script>
<style scoped>
.more {text-align:center; padding:1rem}
button {background:var(--clr-btn-bg);color:var(--clr-btn);padding:.55rem 1rem;border:1px solid var(--clr-border);border-radius:var(--radius-sm);cursor:pointer}
</style>
