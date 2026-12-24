<template>
  <section v-if="owner" id="f95-connection" class="f95-connection" aria-labelledby="f95-heading">
    <h2 id="f95-heading">F95 connection</h2>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="busy" role="status">Checking your connection…</p>
    <template v-else-if="connection?.memberId">
      <p>Linked to <strong>F95 member #{{ connection.memberId }}</strong>. Only you can see this connection.</p>
      <p>Last checked by Desktop {{ new Date(connection.checkedAt).toLocaleString() }}.</p>
      <p>Desktop uses this account to search for installed games. On a new PC, sign in to the same F95 member when prompted.</p>
      <div v-if="confirming" class="confirm">
        <p>Disconnect F95 for all your Desktops? This stops future searches. Your games, matches and ratings stay on OmniList.</p>
        <button type="button" @click="update(true)">Confirm disconnect</button>
        <button type="button" @click="confirming = false">Cancel</button>
      </div>
      <button v-else type="button" @click="confirming = true">Disconnect F95</button>
    </template>
    <template v-else-if="connection">
      <p role="status">{{ removed ? 'F95 disconnected.' : 'No F95 account linked.' }}</p>
      <p>In OmniList Desktop, open <strong>Library → Link F95</strong>. Sign in through the dedicated window and confirm the member shown. Your F95 sign-in stays on that PC.</p>
    </template>
    <button v-if="!busy && !confirming" type="button" @click="update(false)">Refresh F95 connection</button>
  </section>
</template>

<script setup>
import {toRef} from 'vue'
import {useF95Connection} from './useF95Connection'

const props = defineProps({owner:String})
const {connection,busy,error,confirming,removed,update} = useF95Connection(toRef(props,'owner'))
</script>

<style scoped>
.f95-connection { display: grid; gap: .65rem; min-width: 0; }
p { margin: 0; }
.confirm { display: flex; gap: .6rem; flex-wrap: wrap; }
.confirm p { flex-basis: 100%; }
button { color: var(--clr-btn); background: var(--clr-btn-bg); border-radius: var(--radius-input); padding: .5rem .75rem; justify-self: start; }
button:hover { text-decoration: underline; }
</style>
