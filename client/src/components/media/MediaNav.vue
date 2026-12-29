<template>
  <div class="media-nav">
    <button @click="selected('overview')" :class="active === 'overview' ? 'active' : ''">Overview</button>
    <button v-if="hasCharacters" @click="selected('characters')" :class="active === 'characters' ? 'active' : ''">{{ screenCredits ? 'Cast' : 'Characters' }}</button>
    <button v-if="hasStaff" @click="selected('staff')" :class="active === 'staff' ? 'active' : ''">{{ screenCredits ? 'Crew' : 'Staff' }}</button>
    <button @click="selected('reviews')" :class="active === 'reviews' ? 'active' : ''">Reviews</button>
    <button @click="selected('discussions')" :class="active === 'discussions' ? 'active' : ''">Discussions</button>
  </div>
</template>

<script>
export default {
  name: "MediaPageNav",
  props: {screenCredits: Boolean, hasCharacters: Boolean, hasStaff: Boolean},
  watch: {
    hasCharacters(enabled) { if (!enabled && this.active === 'characters') this.selected('overview') },
    hasStaff(enabled) { if (!enabled && this.active === 'staff') this.selected('overview') },
  },
  data() {
    return {
      active: 'overview',
    }
  },
  created() {
    this.$emit('active', this.active)
  },
  methods: {
    selected(string) {
      this.active = string
      this.$emit('active', string)
    }
  }
}
</script>

<style scoped>
.media-nav {
  display: flex;
  width: min(100% - 2rem, 60rem);
  flex-direction: row;
  gap: 1.5rem;
  background-color: transparent;
  overflow-x: auto;
}
button {
  border: unset;
  background-color: transparent;
  cursor: pointer;
  color: var(--clr-text);
  padding-block: .75rem;
}
button:hover {
  color: var(--clr-accent-600);
}
button.active {
  color: var(--clr-accent-400);
  font-weight: 700;
}
</style>
