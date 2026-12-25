<template>
  <section>
    <header>
      <span :class="section === 'user-list' ? 'route-link active' : 'route-link'"
            @click="section = 'user-list'">User List</span>
      <span :class="section === 'thread-reports' ? 'route-link active' : 'route-link'"
            @click="section = 'thread-reports'">Thread Reports</span>
      <span :class="section === 'comment-reports' ? 'route-link active' : 'route-link'"
            @click="section = 'comment-reports'">Comment Reports</span>
      <button v-if="isAdmin" type="button" class="route-link" :class="{active:section === 'reading-review'}"
              @click="section = 'reading-review'">Reading Review</button>
      <button v-if="isAdmin" type="button" class="route-link" :class="{active:section === 'work-review'}"
              @click="section = 'work-review'">Saved Work Review</button>
    </header>
    <div class="main">
      <AdminUserList v-if="section === 'user-list'"/>
      <AdminThreadReports v-if="section === 'thread-reports'"/>
      <AdminCommentReports v-if="section === 'comment-reports'"/>
      <AdminReadingReview v-if="isAdmin && section === 'reading-review'"/>
      <AdminWorkReview v-if="isAdmin && section === 'work-review'" :key="reviewId" :review-id="reviewId"/>
    </div>
  </section>
</template>

<script>
import AdminUserList from "../components/admin/AdminUserList.vue";
import AdminThreadReports from "../components/admin/AdminThreadReports.vue";
import AdminCommentReports from "../components/admin/AdminCommentReports.vue";
import AdminReadingReview from "../components/admin/AdminReadingReview.vue";
import AdminWorkReview from "../components/admin/AdminWorkReview.vue";
import useUser from "../composables/user";

export default {
  name: "AdminPanel",
  components: {
    AdminUserList,
    AdminThreadReports,
    AdminCommentReports,
    AdminReadingReview,
    AdminWorkReview
  },
  computed: {
    isAdmin() { return useUser().getUser().value.user?.role === 'ADMIN' },
    reviewId() {
      const id = this.$route.query.review
      return typeof id === 'string' && /^[a-f\d]{24}$/i.test(id) ? id.toLowerCase() : ''
    }
  },
  watch: {
    reviewId: {immediate:true, handler(id) { if (id && this.isAdmin) this.section = 'work-review' }},
  },
  data() {
    return {
      section: 'user-list',
    }
  }
}
</script>

<style scoped>
section {
  max-width: 100vw;
}
header {
  margin-inline: auto;
  margin-block: 1rem;
  padding-inline: 2rem;
  width: fit-content;
  max-width: 100%;
  display: flex;
  flex-wrap: wrap;
  gap: 2rem;
  overflow-y: auto;
}

.route-link {
  font-size: var(--txt-med);
  cursor: pointer;
}
.route-link.active {
  font-weight: 600;
  border-bottom: 1px solid var(--clr-accent-400);
}

.main {
  width: min(100% - 4rem, 60rem);
  margin-inline: auto;
  overflow-y: auto;
}
</style>
