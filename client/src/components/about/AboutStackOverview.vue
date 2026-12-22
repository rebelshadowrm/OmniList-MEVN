<template>
  <div class="container">
    <h1>About the project</h1>
    <dl>
      <dt>
        <span class="mongo">M</span>
        <span class="express">E</span>
        <span class="vue">V</span>
        <span class="node">N</span>
        Stack
      </dt>
      <dd class="mongo"><img alt="mongo" src="../../assets/mongodb.png">Mongo DB<span class="mongoose">+ Mongoose<img alt="mongoose" src="../../assets/mongoose.png"></span></dd>
      <dd class="express"><img alt="express" src="../../assets/expressjs.svg">Express.js</dd>
      <dd class="vue"><img alt="vue" src="../../assets/vue.svg">Vue + Vite<img alt="vite" src="../../assets/vite.svg"></dd>
      <dd class="node"><img alt="node" src="../../assets/node.svg">Node</dd>
    </dl>
    <section class="provider-credits" aria-labelledby="provider-credits-heading">
      <h2 id="provider-credits-heading">Data credits</h2>
      <a href="https://www.themoviedb.org"><img src="../../assets/tmdb-approved.svg" alt="The Movie Database"></a>
      <p>This product uses the TMDB API but is not endorsed or certified by TMDB.</p>
    </section>
    <section id="catalog-data-sources" ref="catalogDataSources" class="catalog-data-sources"
             tabindex="-1" aria-labelledby="catalog-data-heading">
      <h2 id="catalog-data-heading">List import data sources</h2>
      <p>
        The anime import catalog uses titles and provider IDs from
        <a href="https://github.com/manami-project/anime-offline-database/releases/tag/2026-27">Manami’s anime-offline-database (2026-27)</a>.
        The adapted database is available under the
        <a href="https://opendatacommons.org/licenses/odbl/1-0/">Open Database License 1.0</a>.
        Its individual contents are licensed under the
        <a href="https://opendatacommons.org/licenses/dbcl/1-0/">Database Contents License 1.0</a>.
        A machine-readable copy of the adapted catalog is available at the OmniList API endpoint
        <code>/api/catalog/import-data/anime.json</code>.
      </p>
      <p>
        The manga import catalog uses titles and AniList manga IDs from
        <a href="https://www.wikidata.org/wiki/Wikidata:Main_Page">Wikidata contributors</a>.
        Wikidata’s structured data is available under
        <a href="https://creativecommons.org/publicdomain/zero/1.0/legalcode">CC0 1.0</a>.
      </p>
    </section>
  </div>
</template>

<script>
export default {
  name: "AboutStackOverview",
  mounted() {
    if (this.$route.hash === '#catalog-data-sources') this.$refs.catalogDataSources.focus()
  },
}
</script>

<style scoped>
.container {
  display: flex;
  flex-direction: column;
  place-items: center;
  gap: 2rem;
}

.provider-credits {
  max-width: 36rem;
  padding: 1rem;
  text-align: center;
}

.provider-credits img {
  display: block;
  width: 5rem;
  margin: .75rem auto;
}

.catalog-data-sources {
  display: grid;
  gap: .75rem;
  max-width: 36rem;
  padding: 1rem;
  scroll-margin-block-start: 5rem;
  overflow-wrap: anywhere;
}

.catalog-data-sources a {
  text-decoration: underline;
  text-underline-offset: .15em;
}

h1 {
  font-size: var(--txt-xlrg-fluid);
  border-bottom: 1px solid var(--clr-border);
}

dl {
  display: flex;
  flex-direction: column;
  gap: 1.5rem;
}

dt {
  font-size: 2rem;
  font-weight: 700;
}

dd {
  font-size: 1.5rem;
  font-weight: 500;
  display: flex;
  flex-direction: row;
  flex-wrap: wrap;
  gap: 1rem;
  align-items: center;
}

dd img {
  display: inline-block;
  aspect-ratio: 1;
  height: 3rem;
}

.mongo {
  color: #4DB33D;
}

.mongoose {
  color: #880000;
  align-self: center;
  display: flex;
  flex-wrap: wrap;
  flex-direction: row;
  margin-left: -.25rem;
}

.mongoose img{
  aspect-ratio: unset;
  height: 2rem;
}

.node {
  color: #68A063;
}

.vue {
  color: #41B883;
}

.express {
  color: royalblue;
}

.express img {
  background-color: royalblue;
  border-radius: 100%;
}
</style>
