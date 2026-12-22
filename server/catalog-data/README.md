# Offline import catalog data

These snapshots let list imports resolve exact provider IDs without sending account lists to providers. The files contain public work names and IDs only. A confirmed selection creates or reuses a shared catalog work and creates a separate personal tracking entry.

## Anime

The [Manami anime-offline-database 2026-27 release](https://github.com/manami-project/anime-offline-database/releases/tag/2026-27) is the source of `anime.json`. The derived file retains titles and explicit MyAnimeList or AniList anime IDs. The database is licensed under the [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/) and its individual contents under the [DbCL 1.0](https://opendatacommons.org/licenses/dbcl/1-0/). Full terms and upstream attribution are in [LICENSE-anime.txt](LICENSE-anime.txt). The complete derivative is available in machine-readable form at [anime.json](anime.json).

- Upstream JSON SHA-256: `395be786fb2f98f1fca9e963911b9332110098a080e7e2569902bbc5641d1a41`
- Derived JSON SHA-256: `1602415d45ec4a77b4827962f46f1e1f63fa5fff7a22f2e583da8e79a53b9d4e`

## Manga

`manga.json` contains [CC0 structured data from Wikidata contributors](https://www.wikidata.org/wiki/Wikidata:Licensing), retrieved on 2026-11-30. It uses explicit [AniList manga identifiers](https://www.wikidata.org/wiki/Property:P8731) on Wikidata items with English or Japanese labels. It prefers English when present and excludes IDs assigned to multiple items and items with multiple AniList IDs. No title matching or MyAnimeList ID inference is performed. Wikidata covers part of the AniList reading catalog. Missing or ambiguous references stay in review.

- Derived JSON SHA-256: `57c422d8c16c579ec6a8a84d6ae84abe3bddda341235e46206258aebc6229dd4`
