<template>
  <nav :class="{'profile-nav': !wrap}" :aria-label="label">
    <template v-for="[value, text] in sections" :key="value">
      <button type="button" :class="{active: active === value}" :aria-pressed="active === value"
              @click="$emit('active', value)">{{ text }}</button><wbr v-if="wrap">
    </template>
  </nav>
</template>

<script>
export default {
  name: "ProfileNav",
  emits: ['active'],
  props: {
    active: String,
    wrap: Boolean,
    label: {type: String, default: 'Profile'},
    sections: {type: Array, default: () => [
      ['overview', 'Overview'], ['mediaList', 'List'], ['favorites', 'Favorites'],
      ['socials', 'Socials'], ['reviews', 'Reviews'], ['discussions', 'Discussions'],
    ]},
  }
}
</script>

<style scoped>
 .profile-nav {
   display: flex;
   max-width: 100vw;
   flex-direction: row;
   gap: 1.5rem;
   background-color: var(--clr-secondary-800);
   overflow-x: auto;
 }
 .profile-nav button:first-child {
   margin-left: auto;
 }
 .profile-nav button:last-child {
   margin-right: auto;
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
