<template>
  <div class="forms">
    <p v-if="registered && !isLoggedIn" role="status">Account created. Sign in with your email and password.</p>
    <Login @toggle-form="toggleForm" v-if="hasAccount === true && isLoggedIn === false"/>
    <Register @toggle-form="toggleForm" @registered="registered = true" v-if="hasAccount === false && isLoggedIn === false"/>
  </div>
</template>

<script>
import Login from '../components/Login.vue'
import Register from '../components/Register.vue'
import useUser from "../composables/user";
export default {
  name: "LoginRegister",
  props: {redirectAfterLogin: {type: Boolean, default: true}},
  components: {
    Login,
    Register
  },
  data() {
    return {
      loggedInState: null,
      hasAccount: true,
      registered: false,
      redirecting: false,
    }
  },
  async created() {
    const {getIsLoggedIn} = useUser()
    this.loggedInState = getIsLoggedIn()
  },
  computed: {
    isLoggedIn() {
      return !!(this.loggedInState?.value ?? this.loggedInState)
    }
  },
  async updated() {
    if (!this.isLoggedIn || !this.redirectAfterLogin || this.redirecting) return
    this.redirecting = true
    const supported = await fetch('/api/companion/v1/capabilities', {signal: AbortSignal.timeout(3000)})
      .then(response => response.ok && response.json()).then(info => info?.available === true).catch(() => false)
    if (this.isLoggedIn && this.$route.name === 'LoginRegister') {
      await this.$router.push({name: supported ? 'AccountLibrary' : 'Home'})
    }
  },
  methods: {
    toggleForm(e) {
      this.hasAccount = e
    },
  }

}
</script>

<style scoped>
.forms {
  padding: 2rem;
  margin-block: auto;
}
</style>
