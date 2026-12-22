<template>
<h2>{{ heading }}</h2>
  <div class="staff-cards">
    <component :is="staff.node?.profilePath ? 'router-link' : 'div'" class="staff-card"
         v-for="staff in staffSlice"
         :key="`${staff?.node?.id ?? staff?.node?.name?.userPreferred}-${staff.role}`"
         :to="staff.node?.profilePath ? staff.node.profilePath : undefined">
      <img class="image"
           :src="imageSrc(staff?.node?.image?.medium, 'avatar', staff?.node?.name?.userPreferred)"
           :alt="staff?.node?.name?.userPreferred"
           @error="setFallbackImage($event, 'avatar', staff?.node?.name?.userPreferred)">
      <h3 class="title">{{staff?.node?.name?.userPreferred}}</h3>
      <p class="role">{{staff?.role}}</p>
    </component>
  </div>
</template>

<script>
import {imageOrFallback, useFallbackImage} from "../../utils/fallbackImages";

export default {
  name: "MediaStaff",
  props: {
    heading: {type: String, default: 'Staff'},
    section: String,
    staff: Array,
  },
  computed: {
    staffSlice() {
      return this.section === 'staff' ? this.staff : this.staff?.slice(0, 6)
    }
  },
  methods: {
    imageSrc(src, type, label) {
      return imageOrFallback(src, type, label)
    },
    setFallbackImage(event, type, label) {
      useFallbackImage(event, type, label)
    },
  }
}
</script>

<style scoped>
.staff-cards {
  display: flex;
  flex-wrap: wrap;
  gap: 2rem;
  max-width: 75rem;
}
.staff-card {
  color: inherit;
  text-decoration: none;
  flex: 1 1 30%;
  display: grid;
  grid-template-areas:
      'img title'
      'img role';
  grid-template-columns: max-content 1fr;
  justify-items: end;
  gap: 1rem;
  padding: 1rem;
  background-color: var(--clr-secondary-800-5);
  border-radius: var(--radius);
  min-width: min(28ch, 100%);
  max-width: 100%;
}
.staff-card:hover { text-decoration: underline; }
.staff-card:focus-visible { outline: 2px solid var(--clr-accent-400); outline-offset: 3px; }
.staff-card .image {
  grid-area: img;
  aspect-ratio: 1 / 1.5;
  max-height: 100px;
  border-radius: var(--radius);
}
.staff-card .title {
  grid-area: title;
}
.staff-card .role {
  grid-area: role;
}
</style>
