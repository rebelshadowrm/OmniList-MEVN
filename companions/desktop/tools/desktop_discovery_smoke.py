"""Exercise Desktop's discovery and storage requests using Browser's actual exporter."""
import argparse
from hashlib import shake_128
from io import BytesIO
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import zipfile


def compression_sample(source):
    out = BytesIO()
    with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("payload", source)
    return out.getvalue()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for field in ("cli", "browser", "output"):
        parser.add_argument("--" + field, type=Path, required=True)
    parser.add_argument("--everything", type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="omnilist-discovery-smoke-") as temp:
        base = Path(temp)
        cli = args.cli.resolve()

        def call(op, expected=True, **fields):
            result = subprocess.run([cli, "--data", base / "db"],
                                    input=json.dumps(dict(op=op, **fields), default=str),
                                    capture_output=True, encoding="utf-8", timeout=90)
            if (result.returncode == 0) != expected:
                raise AssertionError(f"{op}: {result.stderr or result.stdout}")
            return json.loads(result.stdout) if expected else result.stderr

        def game(folder, version):
            (folder / "renpy").mkdir(parents=True)
            (folder / "renpy/bootstrap.py").touch()
            (folder / "game/saves").mkdir(parents=True)
            (folder / "game/options.rpy").write_text(
                'define config.name = "Fixture Harbor"\n'
                f'define config.version = "{version}"\n'
                'define config.save_directory = None\n', encoding="utf-8")
            (folder / "game/saves/persistent").write_bytes(b"opaque read-state fixture")
            (folder / "game/saves/1-LT1.save").write_bytes(b"opaque slot fixture")

        root, inbox, dest, store = (base / name for name in ("library", "inbox", "stage", "backups"))
        original, duplicate, replacement, intermediate = (
            root / "original", root / "duplicate", inbox / "incoming", base / "intermediate"
        )
        game(original, "1.0")
        shutil.copytree(original, duplicate)
        game(replacement, "2.0")
        game(intermediate, "1.5")
        store.mkdir()
        dest.mkdir()
        candidate = base / "discovery"
        game(candidate / "portable", "3.0")
        game(root / "excluded", "3.1")
        impostor = candidate / "engine-marker-only/renpy"
        impostor.mkdir(parents=True)
        (impostor / "bootstrap.py").touch()
        call("register", path=root)
        call("register", path=inbox)
        call("register", path=dest)
        call("set_excluded", path=root / "excluded", excluded=True)
        status = call("everything_status", helper=base / "missing/es.exe")
        assert status["helper"] in ("missing", "unsupported") and status["ipc"] == "not_checked"
        fallback = call("discover_everything", helper=base / "missing/es.exe", path=candidate)
        native = call("discover", path=candidate)
        assert fallback["method"] == "native" and fallback["fallbackReason"]
        assert fallback["entries"] == native["entries"] and len(native["entries"]) == 1
        es = None
        if args.everything:
            es = call("everything_status", helper=args.everything.resolve())
            queried = call("discover_everything", helper=args.everything.resolve(), path=candidate)
            assert queried["entries"] == native["entries"]
            es["discoveryMethod"] = queried["method"]
        assert call("scan")["detected"] == 3
        library = call("library")
        records = {Path(e["path"]).name: e for e in library["entries"]}
        current = records["original"]["id"]
        media = records["original"]["media"]
        dupe = records["duplicate"]["id"]
        incoming = records["incoming"]["id"]
        call("organize", media=media, aliases=[], tags=[], collection="", category="", rating=7.5)
        legacy = base / "legacy.json"
        legacy.write_text(json.dumps({"items": [
            {"title": "Existing rated", "path": str(original), "personalTier": "A"},
            {"title": "New rating preview", "path": str(replacement), "personalTier": "A"},
        ]}), encoding="utf-8")
        legacy_preview = call("inspect_import", path=legacy, rules=[
            {"folder": "A", "rating": 8.5, "category": None, "collection": None}
        ])
        expected_ratings = {row["title"]: (row["existingRating"], row["newRating"])
                            for row in legacy_preview["rows"]}
        assert expected_ratings == {"Existing rated": (7.5, None), "New rating preview": (None, 8.5)}
        assert sum(m["rating"] is not None for m in call("library")["media"]) == 1
        module = (args.browser / "extension/core/transfer.js").resolve().as_uri()
        export_script = f"""
import {{ gameDiscoveries }} from {json.dumps(module)};
const now = '2026-11-24T19:50:00.000Z';
const records = [
    {{id:'browser-fixture-one', title:'Alternate Name', aliases:['Fixture Harbor'], identities:['game:f95:90001'], createdAt:now}},
    {{id:'browser-fixture-two', title:'Fixture Harbor', aliases:[], identities:['game:f95:90001'], createdAt:now}},
    {{id:'browser-fixture-three', title:'Queue Only', aliases:[], identities:['game:f95:90002'], createdAt:now}},
];
process.stdout.write(JSON.stringify(gameDiscoveries(records)));
"""
        export = base / "discovery.json"
        export.write_bytes(subprocess.check_output(
            ["node", "--experimental-default-type=module", "--input-type=module", "-e", export_script]
        ))
        call("import_browser", path=export, preview=True)
        assert call("browser_inbox") == []
        receipt = call("import_browser", path=export, preview=False)
        assert (receipt["records"], receipt["uniqueSources"], receipt["added"]) == (3, 2, 2)
        rows = {r["externalId"]: r for r in call("browser_inbox")}
        assert rows["90001"]["exactMedia"] is None
        assert media in {m["media"] for m in rows["90001"]["candidates"]}
        call("browser_decision", provider="F95", external_id="90001", decision="linked", media=media)
        call("browser_decision", provider="F95", external_id="90002", decision="dismissed")
        reimport = call("import_browser", path=export, preview=False)
        assert reimport["existing"] == 2 and reimport["exactProviderMatches"] == 1
        rows = {r["externalId"]: r for r in call("browser_inbox")}
        assert rows["90001"]["media"] == media and rows["90001"]["exactMedia"] == media
        assert rows["90002"]["decision"] == "dismissed"
        assert not any(m["followed"] for m in call("library")["media"])
        bad = base / "unsupported.json"
        bad.write_text(json.dumps({**json.loads(export.read_bytes()), "version": 2}), encoding="utf-8")
        assert "version 1" in call("import_browser", expected=False, path=bad, preview=False)
        call("link", installation=dupe, media=media)
        call("link", installation=incoming, media=media)
        call("set_active", installation=current)
        call("save_backup_root", path=store)
        snapshot = call("backup", installation=current)["snapshot"]
        check = call("storage_review", current=current, incoming=dupe,
                     verify_duplicate=True, policy={"mode": "all"})
        assert check["classification"] == "verified_duplicate" and check["saveState"] == "verified_snapshot"
        assert not check["automaticExpiry"] and not check["changesApplied"]
        assert all(v["staging"] == 0 for v in check["volumes"])
        stage = call("stage", installation=current, root=dest, source=intermediate)
        call("activate", operation=stage["operation"])
        planned = call("storage_review", current=current, incoming=incoming, destination=dest,
                       verify_duplicate=False, policy={"mode": "latest", "copies": 1})
        assert planned["classification"] == "newer_version"
        assert any(row["review"] and row["role"] == "retained" for row in planned["rollback"])
        totals = planned["volumes"]
        assert sum(row["staging"] for row in totals) == sum(row["incoming"] for row in totals)
        assert all(v["peak"] == sum(v[k] for k in ("current", "incoming", "staging", "rollback")) for v in totals)
        assert all(v["free"] is None or v["fits"] == (v["free"] >= v["staging"]) for v in totals)
        budget = call("storage_review", current=current, incoming=incoming, verify_duplicate=False,
                      policy={"mode": "budget", "bytes": 0})
        assert budget["retentionBudgetBelowCurrent"] and original.is_dir()
        call("rollback", operation=stage["operation"])
        assert (original / "game/saves/persistent").read_bytes() == b"opaque read-state fixture"
        recovered = call("recover_files", snapshot=snapshot, mode="persistent", preview=False)
        assert (Path(recovered["recovery"]) / "0/persistent").read_bytes() == b"opaque read-state fixture"

    text = b"define fixture dialogue line\n" * 300
    samples = {"repeatedText": text, "alreadyDeflated": compression_sample(text),
               "highEntropy": shake_128(b"test fixture").digest(8_192)}
    compression = {kind: {"inputBytes": len(value), "zipBytes": len(compression_sample(value))}
                   for kind, value in samples.items()}
    result = {"browser": {"exportedRecords": 3, "uniqueIds": 2, "decisionsPreserved": True,
                          "automaticFollows": False, "unsupportedVersionRejected": True},
              "discovery": {"boundedFallbackMatchesNative": True, "excludedFixtureSkipped": True,
                            "engineMarkerWithoutGameRejected": True,
                            "portableEverything": es},
              "ratings": {"legacyPreviewPreservedExistingRating": True, "mappedRatingApplied": False},
              "storage": {"identicalTreesVerified": True, "stagingPeakEquationVerified": True,
                          "retentionAlternativesPreviewOnly": True,
                          "syntheticActivationRolledBack": True, "persistentBytesRecovered": True},
              "compressionTinyFixtures": compression}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
