<template>
  <section class="my-library" aria-label="Private library">
    <div class="library-head">
      <div>
        <p class="eyebrow">{{ mode }} <span v-if="owner"> · {{ user.userName }}</span></p>
        <h1>My library</h1>
      </div>
      <nav v-if="owner" class="switcher" aria-label="My library">
        <RouterLink to="/discovery/games" :aria-current="route.name==='PrivateGames'?'page':undefined">Games</RouterLink>
        <RouterLink to="/discovery/reading" :aria-current="reading?'page':undefined">Reading</RouterLink>
        <RouterLink to="/discovery/review">Review</RouterLink>
        <RouterLink to="/discovery">Discovery imports</RouterLink>
        <button type="button" :aria-expanded="showBackup" @click="showBackup=!showBackup">Backup &amp; restore</button>
      </nav>
    </div>
    <p class="muted">{{ origin }}</p>
    <p v-if="error" role="alert">{{ error }}</p>
    <template v-else-if="!ready"><p role="status">Checking account storage…</p></template>
    <template v-else-if="!owner">
      <p v-if="local">Create a separate account on this PC. Use a new password. Your hosted library stays separate.</p>
      <p v-else>Sign in to see your private library.</p>
      <LoginRegister :redirect-after-login="false" />
    </template>
    <template v-else>
      <SettingsLibraryBackup v-if="showBackup" :key="owner" @restored="generation++" />
      <ReviewLibrary v-if="route.name==='PersonalReview'" :key="owner+generation" :owner="owner" />
      <ReadingShelf v-else-if="reading" :key="owner+generation" :owner="owner" />
      <PrivateGames v-else :key="owner+generation" :owner="owner" :thread="String(route.params.thread || '')" :lookup="lookup" />
    </template>
  </section>
</template>

<script setup>
import {computed,onMounted,ref,watch} from 'vue'
import {useRoute} from 'vue-router'
import useUser from '../composables/user'
import LoginRegister from './LoginRegister.vue'
import PrivateGames from '../components/library/PrivateGames.vue'
import ReadingShelf from '../components/library/ReadingShelf.vue'
import ReviewLibrary from '../components/library/ReviewLibrary.vue'
import SettingsLibraryBackup from '../components/settings/SettingsLibraryBackup.vue'

const route=useRoute(),reading=computed(()=>route.name==='PrivateReading')
const origin=location.origin
const lookup=ref('')
const account=useUser().getUser()
const user=computed(()=>account.value.user??{}),owner=computed(()=>user.value._id)
const ready=ref(false),error=ref(''),local=ref(false),showBackup=ref(false),generation=ref(0)
const mode=computed(()=>local.value?'This PC · Private':ready.value?'Hosted · Private':'Private')
watch(owner,()=>{showBackup.value=false})
onMounted(async()=>{
  try{
    const result=await fetch('/api/companion/v1/capabilities',{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(30000)})
    const caps=await result.json()
    local.value=caps.libraryMode==='personal'
    lookup.value=({'checker-cache':'F95Checker cache','self-hosted':'the configured F95 indexer'})[caps.savedWork?.gameInterests?.lookup]||''
    if(!result.ok||!caps.available||!caps.savedWork?.gameInterests?.privateDetails||!caps.savedWork?.privateReading?.revision){
      error.value='This Website needs the private library update before you can save here.'
      return
    }
    ready.value=true
  }catch{error.value='Could not reach this Website. Check that your library is running, then reload.'}
})
</script>

<style scoped>
.my-library { margin-inline: auto; padding: clamp(.8rem,3vw,2.5rem); width: min(100%,88rem); color: var(--clr-text); }
.my-library :deep(*) { min-inline-size: 0; max-inline-size: 100%; box-sizing: border-box; overflow-wrap: anywhere; }
.my-library :deep(:is(h1,h2,h3,p,a,button,summary)) { height: auto; white-space: normal; margin: 0; }
.my-library :deep(h1) { font-size: clamp(1.65rem,3vw,2.45rem); letter-spacing: -.03em; line-height: 1.2; }
.my-library :deep(h2) { font-size: 1.35rem; line-height: 1.35; }
.my-library :deep(h3) { font-size: 1.06rem; line-height: 1.45; }
.my-library :deep(a) { color: var(--clr-primary-200); text-decoration: underline; text-underline-offset: .22em; }
.my-library :deep(.muted) { font-size: .87rem; color: var(--clr-text); }
.my-library :deep(.eyebrow) { font-size: .8rem; color: var(--clr-secondary-200); font-weight: 600; margin-bottom: .3rem; }
.my-library :deep(.flow) { display: grid; gap: 1rem; align-content: start; }
.my-library :deep(.toolbar), .switcher, .library-head { display: flex; gap: .65rem; flex-wrap: wrap; align-items: center; }
.library-head { justify-content: space-between; margin-bottom: .4rem; }
.my-library :deep(:is(button,.button)), .switcher a { display: inline-flex; align-items: center; justify-content: center; gap: .45rem;
  padding: .55rem .88rem; color: var(--clr-btn); background: var(--clr-btn-bg); border: 1px solid var(--clr-border);
  border-radius: var(--radius-sm); cursor: pointer; font-weight: 600; font-size: .92rem; min-height: 2.45rem; line-height: 1.35; text-decoration: none; }
.my-library :deep(button:disabled) { opacity: .55; cursor: default; }
.my-library :deep(button.secondary), .switcher :is(a,button) { color: var(--clr-text); background: var(--clr-bg); }
.my-library :deep(:is(a,button,summary):hover), .switcher a[aria-current] { background: var(--clr-primary-600-3); border-color: var(--clr-primary-400); }
.my-library :deep(:focus-visible) { outline: 2px solid var(--clr-accent-400); outline-offset: 3px; }
.my-library :deep(.panel) { padding: clamp(.75rem,1.5vw,1.2rem); border: 1px solid var(--clr-border); border-radius: var(--radius-sm); background: var(--clr-secondary-800-1); }
.my-library :deep(.fields) { display: grid; gap: .8rem; grid-template-columns: repeat(auto-fit,minmax(min(12rem,100%),1fr)); align-items: end; }
.my-library :deep(label) { display: grid; font-size: .91rem; gap: .35rem; }
.my-library :deep(.check) { display: inline-flex; align-items: center; gap: .45rem; cursor: pointer; }
.my-library :deep(:is(input:not([type=checkbox],[type=submit]),textarea,select)) { padding: .55rem .7rem; width: 100%; height: auto; min-height: 2.5rem;
  color: var(--clr-text); font: inherit; border-radius: var(--radius-sm); border: 1px solid var(--clr-border); background: var(--clr-bg); }
.my-library :deep(input[type=checkbox]) { width: 1rem; height: 1rem; cursor: pointer; accent-color: var(--clr-primary-400); flex-shrink: 0; }
.my-library :deep(summary) { cursor: pointer; font-weight: 600; }
.my-library :deep(details[open]>summary) { margin-bottom: .85rem; }
.my-library :deep(.notice) { padding: .7rem 1rem; border-inline-start: .24rem solid var(--clr-primary-400); background: var(--clr-primary-800-3); max-width: none; }
.my-library :deep([role=alert]) { border-inline-start: .24rem solid var(--clr-accent-400); padding: .7rem 1rem; background: var(--clr-accent-800-3); }
.my-library :deep(.chip) { display: inline-block; padding: .14rem .55rem; font-size: .82rem; border-radius: var(--radius-sm); background: var(--clr-primary-800-3); }
.my-library :deep(.highlight) { color: var(--clr-accent-200); }
.my-library :deep(.space) { justify-content: space-between; }
.my-library :deep(.stretch) { flex: 1 1 16rem; }
.my-library :deep(.section-start) { margin-top: 1.4rem; }
@media(max-width: 40rem) {
  .my-library :deep(.toolbar > label:not(.check)) { flex: 1 1 100%; }
  .switcher { gap: .45rem; }
  .switcher :is(a,button) { font-size: .85rem; padding-inline: .6rem; }
}
</style>
