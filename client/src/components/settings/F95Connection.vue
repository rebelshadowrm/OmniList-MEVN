<template>
  <section v-if="owner" id="f95-connection" class="f95-connection" aria-labelledby="f95-heading">
    <h2 id="f95-heading">F95 connection</h2>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="busy" role="status">Checking your connection…</p>
    <template v-else-if="connection?.memberId">
      <p>Your OmniList account remembers <strong>F95 member #{{ connection.memberId }}</strong>. Only you can see this number.</p>
      <p>Last verified in Desktop {{ new Date(connection.checkedAt).toLocaleString() }}.</p>
      <p>Desktop checks My List and the catalog first. For missing games it checks your F95 sign-in before searching by title. Sign in again in Desktop if prompted.</p>
      <div v-if="confirming" class="confirm">
        <p>Disconnect F95 on all your devices? Desktop will stop new F95 title searches. Your games, matches and ratings stay on OmniList.</p>
        <button type="button" @click="update(true)">Confirm disconnect</button>
        <button type="button" @click="confirming = false">Cancel</button>
      </div>
      <button v-else type="button" @click="confirming = true">Disconnect F95</button>
    </template>
    <template v-else-if="connection">
      <p role="status">{{ removed ? 'F95 disconnected.' : 'No F95 account linked.' }}</p>
      <p>In OmniList Desktop, choose <strong>Sign in to F95</strong> during setup or under <strong>Settings → Account &amp; app</strong>. Confirm your member number once. Your F95 sign-in stays on that PC.</p>
    </template>
    <p v-if="connection && !confirming">You can use F95 thread links and existing OmniList entries without signing in to F95.</p>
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
