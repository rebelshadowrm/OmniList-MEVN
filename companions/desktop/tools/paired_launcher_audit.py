"""Examine competing Ren'Py launchers and test review choices in a scratch profile."""

import argparse
import ast
from contextlib import closing
import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory

from catalog_coverage import digest, write_json
from desktop_scan_baseline import cli
from discovery_receipt import lexical
from f95_archive_evidence import bounded_text, ordinary
from vetted_detection_replay import under
from windows_x86_replay import windows_machine


def read_script(path):
    source = bounded_text(path)
    if not source:
        raise ValueError("Expected a bounded package script")
    return ast.parse(source)


def startup_function(script):
    matches = [node for node in script.body if isinstance(node, ast.FunctionDef) and node.name == "main"]
    if len(matches) != 1:
        raise ValueError("Expected one startup function")
    return matches[0]


def env_write(node):
    if not isinstance(node, ast.Assign) or len(node.targets) != 1:
        return None
    target, = node.targets
    if (not isinstance(target, ast.Subscript) or not isinstance(target.slice, ast.Constant)
        or not isinstance(target.slice.value, str) or ast.unparse(target.value) != "os.environ"):
        return None
    return target.slice.value


def branches_for_key(runtime, key):
    branches = [node for node in ast.walk(runtime) if isinstance(node, ast.If)
                and any(isinstance(arg, ast.Constant) and arg.value == key for arg in ast.walk(node.test))]
    return sum(any(isinstance(statement, ast.Assign) for statement in branch.body) for branch in branches)


def verify_launchers(binary, profile, folder, launchers):
    cli(binary, profile, "register", path=str(folder))
    cli(binary, profile, "scan", root=str(folder))
    library = cli(binary, profile, "library")
    installs = [entry for entry in library["entries"] if lexical(entry["path"]) == lexical(folder)]
    if len(installs) != 1:
        raise ValueError("Scratch scanner did not preserve one installation")
    install, = installs
    if install["launcher"] or {lexical(path) for path in install["details"]["launchers"]} != set(launchers):
        raise ValueError("Scratch scan changed the unresolved launcher choices")
    for selection in launchers.values():
        cli(binary, profile, "configure", installation=install["id"], launcher=str(selection))
        result = cli(binary, profile, "library")
        [entry] = [entry for entry in result["entries"] if entry["id"] == install["id"]]
        if lexical(entry["launcher"]) != lexical(selection) or entry["media"] != install["media"]:
            raise ValueError("Launcher choice failed scratch reopen verification")
    return len(launchers)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "batch", "desktop-cli", "prior-vetted-db", "x86-review", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    queue, scope = (args.cohort / f"{name}.private.json" for name in ("queue", "scope"))
    load = lambda path: json.loads(path.read_bytes())
    frozen, configuration, pending = (load(path) for path in (queue, scope, args.batch))
    [target] = pending
    position, ordinal = target["position"], target["ordinal"]
    install = frozen[position]["installs"][ordinal]
    folder = Path(install["path"])
    key = lexical(folder)
    roots, excluded = [[lexical(path) for path in configuration[name]] for name in ("roots", "exclusions")]
    if (frozen[position]["position"] != position or target["launcher"] or not folder.is_absolute()
        or ".." in folder.parts or not ordinary(folder) or not any(key != root and under(key, root) for root in roots)
        or any(under(key, path) for path in excluded)):
        raise ValueError("Pinned package is outside the frozen launcher review")
    binary = args.desktop_cli.resolve(strict=True)
    with TemporaryDirectory(prefix="omnilist-paired-launchers-") as temp:
        profile = Path(temp)
        detected = cli(binary, profile, "detect", path=str(folder))
        if not detected or detected["engine"] != "Ren'Py" or detected["launcher"] or len(detected["launchers"]) != 2:
            raise ValueError("Expected the known pair without an automatic selection")
        launchers = {lexical(path): Path(path) for path in detected["launchers"]}
        if any(windows_machine(path) not in (0x014C, 0x8664) or lexical(path.parent) != key
               or path.suffix.casefold() != ".exe"
               for path in launchers.values()):
            raise ValueError("Unexpected launcher target")
        first, second = (startup_function(read_script(path.with_suffix(".py"))) for path in launchers.values())
        first_env, second_env = ({env for node in func.body if (env := env_write(node))} for func in (first, second))
        runtime = read_script(folder / "renpy/bootstrap.py")
        branches = sum(branches_for_key(runtime, env) for env in first_env ^ second_env)
        if not branches:
            raise ValueError("No distinct startup setting consumed by the port's runtime")
        selections = verify_launchers(binary, profile, folder, launchers)

    prior_db = args.prior_vetted_db.resolve(strict=True)
    with closing(sqlite3.connect(prior_db.as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
        vetted = {lexical(path) for path, in db.execute("SELECT path FROM installation")}
    x86 = {lexical(frozen[row["position"]]["installs"][row["ordinal"]]["path"])
           for row in load(args.x86_review) if row["status"] == "vetted_x86"}
    report = {"frozenTitles": len(frozen), "frozenInstalls": sum(len(row["installs"]) for row in frozen),
              "independentlyVettedFrozenInstalls": len(vetted | x86 | {key}), "newDisjointVettedInstall": key not in vetted | x86,
              "launcherCandidates": len(launchers), "automaticSelections": 0,
              "matchingExecutableBytes": len({digest(path) for path in launchers.values()}) == 1,
              "distinctEnvironmentSettingsConsumedByBootstrap": branches, "scratchVerifiedChoices": selections,
              "sha256": {name: digest(path) for name, path in {"queue": queue, "scope": scope, "batch": args.batch,
                         "desktop": binary, "priorVetted": prior_db, "x86Review": args.x86_review}.items()}}
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    print(json.dumps({name: value for name, value in report.items() if name != "sha256"}, indent=2))


if __name__ == "__main__":
    main()
