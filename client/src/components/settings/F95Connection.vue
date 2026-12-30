<template>
  <section v-if="owner" id="f95-connection" class="f95-connection" aria-labelledby="f95-heading">
    <div class="heading">
      <h2 id="f95-heading">F95 account</h2>
      <button v-if="!confirming" type="button" aria-label="Refresh F95 connection" :disabled="busy" @click="update(false)">
        <span aria-hidden="true">↻</span> Refresh
      </button>
    </div>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="busy" role="status">Checking your connection…</p>
    <template v-else-if="connection?.memberId">
      <div class="account">
        <strong>Linked for Desktop game searches</strong>
        <button v-if="!confirming" type="button" @click="confirming = true">Disconnect F95</button>
      </div>
      <div v-if="confirming" class="confirm">
        <p>Disconnect F95 on all devices? Desktop will stop new F95 searches. Your games, matches, ratings and OmniList app connections will stay in place.</p>
        <button type="button" @click="update(true)">Confirm disconnect</button>
        <button type="button" @click="confirming = false">Cancel</button>
      </div>
      <details v-else>
        <summary>Account details</summary>
        <p>F95 member #{{ connection.memberId }} · Only visible to you</p>
        <p v-if="connection.checkedAt">Last checked by Desktop {{ new Date(connection.checkedAt).toLocaleString() }}</p>
      </details>
    </template>
    <template v-else-if="connection">
      <p role="status">{{ removed ? 'F95 disconnected.' : 'No F95 account linked.' }}</p>
      <p>To search F95 for unidentified games, open <strong>Settings → Account &amp; app → Sign in to F95</strong> in OmniList Desktop.</p>
    </template>
    <p v-if="connection && !confirming" class="note">F95 sign-in stays in your browser or Desktop. You can use saved games and thread links without it.</p>
  </section>
</template>

<script setup>
import {toRef} from 'vue'
import {useF95Connection} from './useF95Connection'

const props = defineProps({owner:String})
const {connection,busy,error,confirming,removed,update} = useF95Connection(toRef(props,'owner'))
</script>

<style scoped>
.f95-connection { display: grid; gap: .9rem; min-width: 0; }
h2, p { margin: 0; }
.heading, .account, .confirm { display: flex; align-items: center; gap: .6rem; flex-wrap: wrap; }
.heading, .account { justify-content: space-between; }
.account { border: 1px solid var(--clr-border); padding: .9rem; border-radius: var(--radius-input); background: var(--clr-secondary-800-3); }
.confirm p { flex-basis: 100%; }
summary { cursor: pointer; width: fit-content; }
details p, .note { margin-top: .45rem; font-size: .875rem; color: var(--clr-primary-200); }
.note { border-top: 1px solid var(--clr-border); padding-top: .75rem; }
button { cursor: pointer; font-size: .9rem; border: 1px solid var(--clr-border); color: var(--clr-text); background: transparent; border-radius: var(--radius-input); padding: .45rem .75rem; }
button:hover:enabled { color: var(--clr-btn); background: var(--clr-btn-bg); border-color: var(--clr-accent-400); }
</style>
