# Game discovery interchange v1

OmniList Browser exports UTF-8 JSON from **Settings → Export game discoveries**. Desktop clients can also parse the file independently of the extension.

```json
{
  "format": "omnilist.game-discovery",
  "version": 1,
  "exportedAt": "2026-11-24T20:00:00.000Z",
  "records": [
    {
      "id": "22358442-d68c-4317-b930-c16bc8ddd53f",
      "title": "Example Game",
      "aliases": ["Example Alternate Title"],
      "sources": [{"provider": "F95", "externalId": "9242"}],
      "discoveredAt": "2026-11-24T19:50:00.000Z"
    }
  ]
}
```

`id` identifies an exported browser record. Use the string `(provider, externalId)` as the source identity across installations. `title` and `aliases` are evidence for candidate matching and can be user-edited. Importers can ignore additional fields within version 1 and must reject an unsupported major version.

An F95 thread is evidence of discovery. Compare canonical provider identities first. Use exact or similar titles to suggest candidates where installations and historical saves have no provider link, then ask the user to confirm. Preserve installation IDs, save associations, playtime and paths in Desktop. This interchange carries no raw browsing URLs, local filesystem paths, save data, gameplay events or follow state. The Desktop consumer is outside this extension.

## Cross-client sample

Use [browser-discovery.mixed.v1.json](../tests/fixtures/browser-discovery.mixed.v1.json) with the shared Companion v1 catalog fixtures. The real mixed exporter reduces five synthetic tabs to four stable source identities. F95 932401 and itch.io fixture-studio/harbor-light refer to one game. F95 932999 has the same title as its predecessor and a different identity. F95 933000 needs a choice between two candidates. The separate session archive retains both occurrences of 932401.

`npm test` checks the export against the sample while ignoring the export timestamp. `npm run test:mevn` verifies the Website draft and explicit save. `npm run test:backlog-consumers` checks the sample and the larger mixed file in both consumers.
