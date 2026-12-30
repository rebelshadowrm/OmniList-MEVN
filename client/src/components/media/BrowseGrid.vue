<template>
  <div ref="grid" class="browse-items">
    <slot :items="visibleItems" />
  </div>
</template>

<script>
export default {
  props: {
    items: {type: Array, required: true},
    more: Boolean,
  },
  data: () => ({columns: 1}),
  computed: {
    visibleItems() {
      // Keep the unfinished row for the next batch. Flush it at end of results,
      // on a pause or on error, so the last few titles are always reachable.
      const remainder = this.items.length % this.columns
      return this.more && remainder ? this.items.slice(0, -remainder) : this.items
    },
  },
  mounted() {
    if (typeof ResizeObserver === 'undefined' || typeof IntersectionObserver === 'undefined') return
    const grid = this.$refs.grid
    const measure = () => {
      const tracks = getComputedStyle(grid).gridTemplateColumns
      this.columns = tracks.split(/\s+/).length
    }
    measure()
    this.observer = new ResizeObserver(measure)
    this.observer.observe(grid)
  },
  beforeUnmount() { this.observer?.disconnect() },
}
</script>

<style scoped>
.browse-items {
  display: grid;
  font-size: var(--txt-xsm);
  grid-template-columns: repeat(auto-fill, min(100%, 60ch));
  justify-content: center;
  gap: 1.5rem;
  margin: 2rem;
}
</style>
