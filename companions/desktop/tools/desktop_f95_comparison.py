"""Offline comparison against synthetic thread references and package evidence.

The reference behavior is the text extractor documented in F95Checker
modules/utils.py lines 242–248, blob 2bb7087e2142d86c697ce5946907c45c52f682b3.
It is a text extractor, not a host validator. No remote code or URL is opened.
The short-search comparison models only the operations in docs/f95-workflows.md.
"""
import argparse
from collections import Counter
import json
from pathlib import Path
import re
import subprocess
import tempfile
import time

from catalog_coverage import compact
from desktop_fixture_env import cli_environment
from f95_replay import candidate_index, match_copy


def references():
    # Same two-page backlog and independent variants as the two other clients.
    host = "https://f95zone.to/threads/"
    backlog = [(f"{host}fixture.{7000 + n % 300}/page-{1 + n // 300}", str(7000 + n % 300))
               for n in range(600)]
    extra = [
        (host+"same-game-v0-9.99101/", "99101"), (host+"same-game-v0.10.99101/page-29?view=latest#p", "99101"),
        (host+"99101?view=latest", "99101"), ("https://www.f95zone.com/threads/game.99101/unread", "99101"),
        (host+"same-game-v0-9.99102/page-1", "99102"), (host+"same-game-s2.99103", "99103"),
        (host+"fixture.00099101/", "99101"), (host+"00099101/", "99101"),
        (host+"99101/redirect?to=/threads/99104/", "99101"), (host+"99101.99107/page-2", "99107"),
        (host+"99101next", None), (host+"fixture.99101abc", None), (host+".99101/", None),
        (host+"game.0/", None), (host+"9999999999999999/", None),
        ("https://test.invalid/threads/fixture.99101/", None), ("https://f95zone.to.example.test/threads/99101/", None),
        ("https://f95zone.to/?next=/threads/99101/", None), ("https://f95zone.to:9443/threads/99101/", None),
        ("https://f95zone.to/other/threads/issuer.99101/", None), ("https://f95zone.to/threads/", None),
        ("https://f95zone.to/sam/latest_alpha/", None), ("https://f95zone.com/threads/numbers.121.314.99101/", "99101"),
        (host+"bad%2Fpath.99101/", None), (host+"slug%40test.99101/", None), (host+"bad%HH.99101/", None),
        (host+"99101/threads/99104/", None), (host+"%20.99101/", None), (host+"...99101/", None),
    ]
    return {"backlog": backlog, "variants": extra}


def text_extractor(raw):
    # Same read-only ASCII interpretation as the shared pilot comparison.
    if "threads/" not in raw:
        return None
    parts = raw.split("threads/", 1)[1].split("/", 1)[0].split(".")
    number = (len(parts) > 1 and re.match(r"[0-9]+", parts[1])) or re.match(r"[0-9]+", parts[0])
    return str(int(number[0])) if number else None


def score(cases, matcher):
    stats = Counter(correctId=0, correctExclusion=0, miss=0, differentId=0, falseId=0)
    for evidence, expected in cases:
        result = matcher(evidence)
        if result == expected:
            stats["correctId" if expected else "correctExclusion"] += 1
        elif result is None:
            stats["miss"] += 1
        else:
            stats["differentId" if expected else "falseId"] += 1
    return stats


def urls(cli, scratch):
    game = scratch / "games" / "package"
    (game / "renpy").mkdir(parents=True)
    (game / "renpy/bootstrap.py").write_bytes(b"# controlled fixture")
    (game / "game").mkdir()
    (game / "game/options.rpy").write_bytes(
        b'define config.name = "Fixture Harbor"\ndefine config.version = "1.0"\ndefine config.save_directory = None\n')
    env = cli_environment(scratch)
    command = [cli, "--data", scratch / "data", "--renpy-save-root", env["RENPY_PATH_TO_SAVES"], "--stream"]
    with subprocess.Popen(command, cwd=scratch, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, encoding="utf-8") as native:
        def call(op, **fields):
            native.stdin.write(json.dumps(dict(op=op, **fields)) + "\n")
            native.stdin.flush()
            return json.loads(native.stdout.readline())

        try:
            assert "result" in call("register", path=str(game.parent))
            assert call("scan")["result"]["detected"] == 1
            row, = call("f95_discovery")["result"]["rows"]

            def desktop(raw):
                preview = call("f95_review_thread", installation=row["installation"], evidence=row["evidence"],
                               mode="preview", reference=raw)
                return preview.get("result", {}).get("thread", {}).get("id")

            checks = {kind: {name: score(rows, fn) for name, fn in
                            (("desktop", desktop), ("textExtractorModel", text_extractor))}
                      for kind, rows in references().items()}
            unmodified, = call("library")["result"]["entries"]
            assert not unmodified["launches"] and not unmodified["f95Work"]
            return checks
        finally:
            native.stdin.close()
            native.wait(timeout=10)


def titles():
    catalogue = [
        ("99101", "Fixture Harbor", "Red Studio", "1.0"),
        ("99101", "Fixture Harbor", "Red Studio", "1.1"),
        ("99102", "Quartz Lighthouse", "Blue Studio", "1.0"),
        ("99103", "Fixture Harbor", "Blue Studio", "2.0"),
        ("99104", "Quartz Lighthouse II", "Blue Studio", "1.0"),
        ("99105", "Amber Orchard", "Red Studio", "Season 1 v1.0"),
        ("99106", "Amber Orchard", "Blue Studio", "Season 2 v1.0"),
        ("99107", "Winter Courtyard", "Red Studio", "Season 2 v1.0"),
    ]
    evidence = [
        (("Fixture Harbor", "Red Studio", "1.0"), "99101"),
        (("Fixture Harbor", "Red Studio", "1.1"), "99101"),
        (("Fixture Harbor", "Blue Studio", "2.0"), "99103"),
        (("Fixture Harbor", None, "1.0"), None),
        (("Quartz Lighthouse", None, "1.0"), "99102"),
        (("Quartz Lighthouse II", "Blue Studio", "1.0"), "99104"),
        (("Amber Orchard Season 1", "Red Studio", "1.0"), "99105"),
        (("Amber Orchard Season 2", "Blue Studio", "1.0"), "99106"),
        (("Amber Orchard Season 1", "Blue Studio", "1.0"), None),
        (("Amber Orchard", None, "1.0"), None),
        (("Winter Courtyard Season 1", "Red Studio", "1.0"), None),
        (("Winter Courtyard Season 2", "Red Studio", "1.0"), "99107"),
        (("Winter Courtyard Season 2 Remake", "Red Studio", "1.0"), None),
    ]
    index = candidate_index({"page": [dict(id=i, title=t, creator=c, version=v) for i, t, c, v in catalogue]})

    def desktop(values):
        title, creator, version = values
        item = dict(title=title, folder=title, path="D:\\Fixture\\" + title,
                    creators=[{"name": creator}] if creator else [], version=version, bundledF95=[])
        return match_copy(item, set(), index, allow_parent=False).get("id")

    def lookup(values):
        title = values[0]
        # Count only a unique hit after exact-name lookup, then first words.
        # This is a documented-mode proxy, not the installed app's private ranking.
        for query in (title, " ".join(title.split()[:2])):
            hits = {entity for entity, label, _, _ in catalogue if compact(label) == compact(query)}
            if hits:
                return next(iter(hits)) if len(hits) == 1 else None
        return None

    return {"count": len(evidence), "nameFirstWordsProxy": score(evidence, lookup),
            "desktop": score(evidence, desktop)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cli", type=Path)
    parser.add_argument("--measure", action="store_true", help="Report pre-fix differences")
    args = parser.parse_args()
    start = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="omnilist-f95-") as directory:
        scratch = Path(directory).resolve(strict=True)
        assert scratch.parent == Path(tempfile.gettempdir()).resolve(strict=True)
        results = urls(args.cli.resolve(strict=True), scratch)
        results.update(titles=titles(), synthetic=True, externalRequests=0, seconds=round(time.monotonic() - start, 2))
        print(json.dumps(results, indent=2))
        if not args.measure:
            for key in ("variants", "backlog", "titles"):
                match = results[key]["desktop"]
                assert not (match["falseId"] or match["differentId"] or match["miss"]), key


if __name__ == "__main__":
    main()
