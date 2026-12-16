"""Measure Desktop title coverage against a dated VNDB dump using a local join."""

import argparse
from collections import Counter, defaultdict
from contextlib import closing
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import tarfile
import unicodedata

import zstandard


DECLARED = {"literal config.name", "RPA options.rpy config.name", "Ren'Py packaged build manifest",
            "Unity app.info", "Electron package.json"}
LABELS = ("confirmed", "ambiguous", "no_hit", "failed", "not_attempted")
COPY_ESCAPES = {"n": "\n", "r": "\r", "t": "\t", "\\": "\\"}


def exact(title):
    return " ".join(unicodedata.normalize("NFKC", title).casefold().split())


def compact(title):
    return "".join(c for c in exact(title) if c.isalnum())


def snapshot(path):
    query = """
        SELECT m.title,i.title,json_extract(o.details,'$.titleSource'),
               json_extract(o.details,'$.namespace'),coalesce(d.aliases,'[]')
        FROM installation i JOIN media m ON m.id=i.media_id
        LEFT JOIN observation o ON o.installation=i.id
        LEFT JOIN media_details d ON d.media=m.id
        WHERE i.available=1 AND i.id NOT IN (SELECT installation FROM embedded_copy)
          AND i.id NOT IN (SELECT installation FROM removed_installation)
    """
    with closing(sqlite3.connect(path.resolve(strict=True).as_uri() + "?mode=ro", uri=True)) as source, \
            closing(sqlite3.connect(":memory:")) as db:
        source.backup(db)
        rows = db.execute(query).fetchall()
    groups = defaultdict(set)
    for title, detected, source, namespace, aliases in rows:
        groups[exact(title)].add((title, detected or "", source or "", namespace or "", tuple(sorted(json.loads(aliases)))))
    sizes = Counter(exact(row[0]) for row in rows)
    return [{"key": key, "installs": sizes[key], "evidence": sorted(groups[key])} for key in sorted(groups)]


def write_json(path, obj):
    temp = path.with_suffix(path.suffix + ".tmp")
    temp.write_text(json.dumps(obj, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    temp.replace(path)


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def copy_value(value):
    return "" if value == r"\N" else re.sub(r"\\([nrt\\])", lambda match: COPY_ESCAPES[match[1]], value)


def catalog(path):
    names = defaultdict(set)
    labels = defaultdict(set)
    developers = defaultdict(set)
    producer = {}
    release_names = defaultdict(set)
    release_devs = defaultdict(set)
    release_works = defaultdict(set)
    stamp = None
    find = {"vn", "vn_titles", "producers", "releases_titles", "releases_producers", "releases_vn"}
    with path.open("rb") as raw, zstandard.ZstdDecompressor().stream_reader(raw) as decoded, \
            tarfile.open(fileobj=decoded, mode="r|") as archive:
        for member in archive:
            if member.name == "TIMESTAMP":
                stamp = archive.extractfile(member).read().decode().strip()
            if member.name.removeprefix("db/") not in find or not member.name.startswith("db/"):
                continue
            table = member.name[3:]
            find.remove(table)
            for line in archive.extractfile(member):
                cols = line.decode().rstrip("\n").split("\t")
                entity = cols[0]
                if table == "vn":
                    names[entity].update(("alias", alias) for alias in copy_value(cols[11]).splitlines())
                elif table == "vn_titles":
                    kind = "official_title" if cols[2] == "t" else "unofficial_title"
                    names[entity].update((kind, copy_value(col)) for col in cols[3:5])
                elif table == "producers":
                    producer[entity] = copy_value(cols[4]) or copy_value(cols[3])
                elif table == "releases_titles":
                    if cols[2] == "f":
                        release_names[entity].update(copy_value(col) for col in cols[3:5])
                elif table == "releases_producers" and cols[2] == "t":
                    release_devs[entity].add(cols[1])
                elif table == "releases_vn":
                    release_works[entity].add(cols[1])
    if find or not stamp or not names or not release_works:
        raise ValueError("Incomplete VNDB dump")
    for release, entities in release_works.items():
        for entity in entities:
            developers[entity].update(producer[pid] for pid in release_devs[release] if pid in producer)
            names[entity].update(("release_title", name) for name in release_names[release])
    for entity, variants in names.items():
        for kind, name in variants:
            if name:
                labels[entity].add((kind, name))
    return stamp, labels, developers


def index(labels, key):
    hits = defaultdict(lambda: defaultdict(set))
    for entity, variants in labels.items():
        for kind, title in variants:
            if normalized := key(title):
                hits[normalized][entity].add((kind, title))
    return hits


def classify(group, hits, diagnostics, developers, improved=False):
    candidates = hits.get(group["key"], {})
    if not candidates:
        nearby = sorted(diagnostics.get(compact(group["key"]), {}))
        cause = "title_format_variant" if nearby else "no_exact_work_alias_or_release"
        baseline = {"status": "no_hit", "reason": cause, "diagnosticCandidates": nearby}
    elif len(candidates) != 1:
        baseline = {"status": "ambiguous", "reason": "multiple_works", "candidates": sorted(candidates)}
    else:
        entity, matched = next(iter(candidates.items()))
        strong = sorted({detected for _, detected, source, _, _ in group["evidence"]
                         if source in DECLARED and set(hits.get(exact(detected), {})) == {entity}})
        baseline = {"status": "ambiguous", "reason": "needs_corroboration", "candidates": [entity],
                    "matched": sorted(matched), "developers": sorted(developers[entity])}
        if strong and official_title(matched) and len(compact(group["key"])) >= 8:
            baseline.update(status="confirmed", reason="declared_title_and_unique_official_title", declaredTitles=strong)
    if not improved:
        return baseline
    return match_declared_variants(group, hits, diagnostics, developers, candidates, baseline)


def official_title(matched):
    return any(kind == "official_title" for kind, _ in matched)


def match_declared_variants(group, hits, compact_hits, developers, original, baseline):
    media_key = compact(group["key"])
    works = set(original)
    corroborated = defaultdict(set)
    for _, title, source, namespace, _ in group["evidence"]:
        if source not in DECLARED or not title:
            continue
        literal = hits.get(exact(title), {})
        works.update(literal)
        if len(media_key) < 8 or compact(title) != media_key:
            continue
        namespace_title = re.sub(r"-\d{10}$", "", namespace)
        variants = literal or (compact_hits.get(media_key, {}) if compact(namespace_title) == media_key else {})
        works.update(variants)
        for entity, labels in variants.items():
            if official_title(labels):
                corroborated[entity].update(labels)
    if len(works) > 1 and original and works != set(original):
        return {"status": "ambiguous", "reason": "conflicting_title_evidence", "candidates": sorted(works)}
    if baseline["status"] == "confirmed" or len(works) != 1 or len(corroborated) != 1:
        return baseline
    entity, matched = next(iter(corroborated.items()))
    return {"status": "confirmed", "reason": "corroborated_declared_title_variant", "candidates": [entity],
            "matched": sorted(matched), "developers": sorted(developers[entity])}


def counts(keys, rows):
    count = Counter(rows.get(key, {}).get("status", "not_attempted") for key in keys)
    return {label: count[label] for label in LABELS}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--source", type=Path, help="Read-only Desktop SQLite input for a new run")
    source.add_argument("--frozen", type=Path, help="Reuse a prior audit's extracted title snapshot")
    parser.add_argument("--dump", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True, help="Directory under ignored artifacts/")
    parser.add_argument("--batch", type=int, default=75)
    parser.add_argument("--method", choices=("baseline", "declared-variants"), default="baseline")
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1] / "artifacts"
    out = args.output.resolve()
    if not out.is_relative_to(root.resolve()) or args.batch < 1:
        parser.error("use an output directory under artifacts/ and a positive batch size")
    out.mkdir(parents=True, exist_ok=True)
    frozen, checkpoint = out / "titles.private.json", out / "results.private.json"
    if not frozen.exists():
        if args.source:
            write_json(frozen, snapshot(args.source))
        elif args.frozen:
            frozen.write_bytes(args.frozen.read_bytes())
        else:
            parser.error("a new run requires --source or --frozen")
    elif args.source or args.frozen:
        parser.error("the title snapshot already exists; omit --source and --frozen to resume")
    groups = json.loads(frozen.read_text(encoding="utf-8"))
    size = min(40, len(groups))
    sample = {(2*i+1)*len(groups)//(2*size) for i in range(size)}
    order = sorted(range(len(groups)), key=lambda i: (i not in sample, i))
    stamp, labels, developers = catalog(args.dump)
    hits, diagnostics = index(labels, exact), index(labels, compact)
    inputs = {"dumpSha256": digest(args.dump), "dumpTimestamp": stamp, "titleSnapshotSha256": digest(frozen),
              "method": args.method}
    state = {"inputs": inputs, "rows": {}}
    if checkpoint.exists():
        state = json.loads(checkpoint.read_text(encoding="utf-8"))
        state["inputs"].setdefault("method", "baseline")
        if state["inputs"] != inputs:
            parser.error("the catalog dump or frozen snapshot changed")
    rows = state["rows"]
    pending = [i for i in order if str(i) not in rows][:args.batch]
    for i in pending:
        rows[str(i)] = classify(groups[i], hits, diagnostics, developers, args.method == "declared-variants")
    write_json(checkpoint, state)
    all_keys, sample_keys = list(map(str, range(len(groups)))), list(map(str, sorted(sample)))
    report = {"VNDB": {"systematicSample": counts(sample_keys, rows), "fullSnapshot": counts(all_keys, rows)},
              "distinctTitles": len(groups), "installations": sum(group["installs"] for group in groups),
              "sampleSize": size, "sampleInstallations": sum(groups[i]["installs"] for i in sample),
              "catalogWorks": len(labels), "dumpTimestamp": stamp,
              "reasons": dict(Counter(row["reason"] for row in rows.values()))}
    write_json(out / "summary.json", report)
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
