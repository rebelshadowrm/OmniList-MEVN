# Desktop library references

The local OmniList MEVN checkout at 057697b provides game search, game detail, authenticated imports, provider refresh and authenticated per-game library state. A single catalog entity can have VNDB and F95 source records. Detail preserves provider provenance and returns the OmniList community average separately. The desktop should consume these routes and keep its filesystem and backup state local.

| Reference | What applies to OmniList |
| --- | --- |
| [F95Checker](https://github.com/WillyJL/F95Checker) | The GPL-3.0 client checks thread change timestamps in batches before fetching full details. Its operator describes the hosted cache as dedicated to F95Checker. OmniList keeps change checks behind its own MEVN adapter. |
| [F95 Manager](https://github.com/farvend/F95-Manager) | Its installed-library actions pair launch, reveal and removal. OmniList adds preservation and a distinct quarantine step. Use it as a workflow reference. No license was identified in GitHub metadata. |
| [YAM](https://github.com/MillenniumEarl/YAM) | MIT-licensed updater that frames discovery and updates as separate activities. Local archive activation is the starting point for OmniList. |
| [Playnite](https://github.com/JosefNemec/Playnite) | MIT-licensed library manager with integrations for different game libraries. Use its collection and filter workflows as functional references. |
| [Ren’Py](https://github.com/renpy/renpy) | The engine source documents save paths, the ZIP save container, and runtime conventions. Individual components carry their own license notices. |
| [unrpyc](https://github.com/CensoredUsername/unrpyc) | A decompiler demonstrates how version-dependent compiled script formats are. Review its license and bundled components before reuse. Ordinary discovery reads only bounded text, container metadata, and JSON. |
| [Everything SDK](https://www.voidtools.com/support/everything/sdk/) | Optional Windows IPC against an installed Everything instance. Redistribution and runtime availability require separate evaluation. Directory browsing works without it. |
| [VNDB Kana](https://api.vndb.org/kana) | Explicit field selection, pagination and rate limits. Desktop metadata comes through the website's VNDB adapter. Provider scores retain their own scales and missing popularity remains missing. |

ZIP uses the existing Rust staging path. Libarchive is a BSD-licensed candidate for controlled per-entry extraction on Windows and Linux. 7-Zip supports file-name encryption and solid compression, so a list-then-extract CLI wrapper would also need to handle hidden headers and bound decoder work. Keep RAR and 7z disabled until a reader can reject linked or redirected entries, normalize names before creating files, and enforce limits on actual decoded bytes. Include encrypted, solid and split-volume cases in the compatibility fixtures before deciding which formats to accept. [Libarchive](https://www.libarchive.org/) · [7z format](https://www.7-zip.org/7z.html)


The current local MEVN checkout also exposes the authenticated Companion v1 contract. The desktop uses revision-checked imports and mutations, paginated change cursors, and exact canonical media links. The publish request carries only the reviewed personal tracking values and optional collection memberships. The live VNDB test used the website?s existing adapter. The F95 connector remains disabled without an authorized indexer. The references above informed provider IDs and update review flows. Package staging and backup verification use OmniList?s own Rust services.
