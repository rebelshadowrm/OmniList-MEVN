<template>
  <article class="flow" aria-label="My List">
    <div class="toolbar space">
      <RouterLink to="/discovery/games">All my games</RouterLink>
      <p class="eyebrow">My List · F95 {{ row.externalId }}</p>
    </div>
    <section class="panel flow">
      <div class="toolbar space">
        <div>
          <h2><RouterLink v-if="row.mediaId" :to="'/games/'+row.mediaId">{{ row.title }}</RouterLink><template v-else>{{ row.title }}</template></h2>
          <p v-if="d.developer">{{ d.developer }}</p>
        </div>
        <a :href="row.returnUrl" class="button" target="_blank" rel="noreferrer noopener">Open F95 thread</a>
      </div>
      <div class="toolbar">
        <strong>{{ game.status }}</strong>
        <span v-if="game.grade" class="chip">Grade {{ game.grade }}</span>
        <span>{{ game.rating == null ? 'Unrated' : game.rating + '/10' }}</span>
        <span v-if="row.tracking?.progress!=null">{{ row.tracking.progress }}% progress</span>
        <span class="chip">{{ row.verified ? 'Verified catalog identity' : 'Source needs verification' }}</span>
        <span v-if="row.review==='deferred'">Deferred</span>
      </div>
      <p v-if="row.privateTracking" role="status">This history is private. The catalog has yet to verify this thread. Keep the tab open until you check the match.</p>
      <p v-else-if="row.conflict" role="alert">The saved identity and account evidence disagree. Keep the source open while you check both IDs in Discovery.</p>
      <p class="description">{{ d.description || 'No description saved. Add your own below or check for missing details.' }}</p>
      <p v-if="d.aliases?.length" class="muted">Also known as {{ d.aliases.join(' · ') }}</p>
      <div v-if="game.tags.length" class="toolbar">
        <span class="chip" v-for="tag in game.tags" :key="tag">{{ tag }}</span>
      </div>
      <dl>
        <div><dt>Installation</dt><dd>{{ installation }}<span v-if="row.copies?.length"> · {{ row.copies.length }} copies reported</span></dd></div>
        <div><dt>Installed version</dt><dd>{{ row.installedVersion || 'Unknown' }}</dd></div>
        <div><dt>Last version played</dt><dd>{{ row.tracking?.lastPlayedVersion || 'Unknown' }}</dd></div>
        <div><dt>Last played</dt><dd>{{ date(row.tracking?.lastPlayedAt) }}</dd></div>
        <div><dt>Latest release</dt><dd>{{ game.release ? game.release+' · '+row.freshness : 'Unknown' }}</dd></div>
        <div><dt>Has update</dt><dd :class="{highlight:game.update==='yes'}">{{ updates[game.update] }}</dd></div>
        <div><dt>Captured version</dt><dd>{{ d.version || 'Unknown' }}</dd></div>
        <div><dt>Last release check</dt><dd>{{ date(row.checkedAt) }}</dd></div>
      </dl>
      <p class="muted">To attach a ZIP to this game, use <strong>Open release page</strong> in Desktop before choosing a mirror.</p>
      <div v-if="row.installedVersion&&lookup&&!row.conflict&&row.state!=='ignored'" class="toolbar">
        <span v-if="row.hasUpdate===true">An update is waiting. Verify the release in Desktop.</span>
        <template v-else>
          <button :disabled="busy" @click="emit('enrich',row,true)">Check release</button>
          <span class="muted">Sends this thread ID to {{ lookup }}. Successful checks are reused for 24 hours.</span>
        </template>
      </div>
      <p v-if="row.saveOnly">Only save files were reported. Play history and grade need separate evidence.</p>
      <p v-if="row.review==='accepted'">You reviewed this source. Catalog verification remains separate.</p>
      <div class="toolbar">
        <RouterLink v-if="row.mediaId" :to="'/games/'+row.mediaId">Catalog &amp; personal tracking</RouterLink>
        <RouterLink v-if="!row.trackingId||row.conflict" to="/discovery">Review matches in Discovery</RouterLink>
      </div>
      <div class="links flow">
        <h3>Saved links</h3>
        <a v-for="url in links" :key="url" :href="url" target="_blank" rel="noreferrer noopener">{{ url }}</a>
      </div>
      <p class="muted">Captured {{ date(d.capturedAt) }} · Record {{ row.id }} <span v-if="row.trackingId"> · Tracking {{ row.trackingId }}</span></p>
    </section>
    <details class="panel">
      <summary>Edit private details</summary>
      <form class="flow" @submit.prevent="save">
        <p>Changes apply only to this page. Future imports keep your edits. Blank text fields retain the saved value.</p>
        <div class="fields">
          <label>Game title<input v-model.trim="edit.title" maxlength="240" required></label>
          <label>Developer<input v-model.trim="edit.developer" maxlength="160"></label>
          <label>Version label<input v-model.trim="edit.version" maxlength="80"></label>
        </div>
        <label>Description<textarea v-model.trim="edit.description" maxlength="3000" rows="5"></textarea></label>
        <div class="fields">
          <label>Tags, comma separated<input v-model="edit.tags"></label>
          <label>Aliases, comma separated<input v-model="edit.aliases"></label>
        </div>
        <label>Add another return link for this thread<input v-model.trim="extra" type="url" maxlength="2048" placeholder="Thread or specific post"></label>
        <p v-if="extra&&!sameId" role="alert">Use a link to F95 thread {{ row.externalId }}.</p>
        <div class="toolbar"><button :disabled="busy||!sameId" type="submit">Save private edits</button></div>
      </form>
    </details>
    <div v-if="game.missing.length" class="panel flow">
      <h3>Missing {{ game.missing.join(', ') }}</h3>
      <p v-if="lookup">Checking sends this thread ID to {{ lookup }}. Your stored details stay available offline.</p>
      <p v-else>F95 lookups are off. Edit the page here or queue it for a later check.</p>
      <div class="toolbar">
        <button v-if="lookup" :disabled="busy||row.state==='ignored'||row.conflict" @click="emit('enrich',row)">Check missing details</button>
        <button v-else-if="!row.queued" :disabled="busy||row.state==='ignored'||row.conflict" @click="change('queue')">Queue missing details</button>
        <button v-if="row.queued" class="secondary" :disabled="busy" @click="change('unqueue')">Remove from queue</button>
      </div>
    </div>
    <div class="toolbar">
      <button v-if="row.state==='ignored'" :disabled="busy" @click="change('restore')">Restore interest</button>
      <button v-else-if="row.state!=='watchlist'&&!row.tracking" :disabled="busy" @click="change('save')">Save link</button>
      <button class="secondary" :disabled="busy" @click="change('review',{decision:row.review==='deferred'?'open':'deferred'})">
        {{ row.review==='deferred'?'Return to review':'Defer review' }}
      </button>
      <button v-if="row.state==='watchlist'" class="secondary" :disabled="busy" @click="remove=!remove">Remove interest</button>
    </div>
    <div v-if="remove" class="panel flow">
      <p>Remove this game from your interests? It stays under Removed interests. Your account history, catalog and files stay intact.</p>
      <div class="toolbar">
        <button :disabled="busy" @click="change('remove')">Confirm removal</button>
        <button class="secondary" @click="remove=false">Cancel</button>
      </div>
    </div>
  </article>
</template>
<script setup>
import {computed,ref} from 'vue'
import {threadId,words} from '../../utils/privateGames'
const props=defineProps({game:{type:Object,required:true},busy:Boolean,lookup:String})
const emit=defineEmits(['change','enrich'])
const row=computed(()=>props.game.row),d=computed(()=>row.value.details)
const links=computed(()=>[...new Set([row.value.returnUrl,...d.value.links])])
const date=value=>value?new Date(value).toLocaleString():'Unknown'
const installation=computed(()=>({yes:'Installed',no:'Not installed',unknown:'Unknown'})[props.game.installed])
const updates={yes:'Yes',no:'No',unknown:'Unknown'}
const initial={title:row.value.title,developer:d.value.developer??'',description:d.value.description??'',
  version:d.value.version??'',aliases:d.value.aliases.join(', '),tags:d.value.tags.join(', ')}
const edit=ref({...initial}),extra=ref(''),remove=ref(false)
const sameId=computed(()=>!extra.value||threadId(extra.value)===row.value.externalId)
function change(action,values={}) { emit('change',action,[{externalId:row.value.externalId,baseRevision:row.value.revision,...values}]) }
function save(){
  const edits={}
  for(const [key,value] of Object.entries(edit.value)) {
    if(value===initial[key])continue
    if(['aliases','tags'].includes(key))edits[key]=words(value)
    else if(value)edits[key]=value
  }
  change('edit',{edits,...(extra.value&&{links:[extra.value]})})
}
</script>
<style scoped>
article > * { margin-block: 0; }
dl { display: grid; gap: .9rem; grid-template-columns: repeat(auto-fit,minmax(min(14rem,100%),1fr)); border-block: 1px solid var(--clr-border); padding-block: 1rem; }
dt { font-size: .82rem; color: var(--clr-secondary-200); }
dd { font-weight: 600; }
.description { line-height: 1.7; white-space: pre-line; max-width: 82ch; }
.links { gap: .5rem; }
</style>
