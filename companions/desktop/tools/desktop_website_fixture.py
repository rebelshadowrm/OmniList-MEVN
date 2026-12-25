"""Run the Windows smoke against a private build of the Website Companion sandbox."""
import argparse
from contextlib import contextmanager
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

from device_link_smoke import port


@contextmanager
def website_copy(website, prepared=False):
    """Build only the disposable copy, or copy the frozen Website including its public assets."""
    with tempfile.TemporaryDirectory(prefix="desktop-website-") as temp:
        root = Path(temp).resolve(strict=True)
        assert root.parent == Path(tempfile.gettempdir()).resolve(strict=True)
        if prepared:
            assert (website / "server/public/index.html").is_file()
            files = ["package.json", "package-lock.json"]
            for area in ("server", "shared"):
                for parent, dirs, names in os.walk(website / area, followlinks=False):
                    dirs[:] = [entry for entry in dirs if not entry.startswith(".") and
                               entry not in {"node_modules", "coverage", "artifacts"}
                               and not (Path(parent) / entry).is_junction()]
                    files.extend((Path(parent) / file).relative_to(website).as_posix() for file in names)
        else:
            files = subprocess.check_output(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard",
                                             "--", "server", "client", "shared", "package.json", "package-lock.json"],
                                            cwd=website).decode("utf-8").split("\0")
        for name in filter(None, files):
            path = Path(name)
            if ((not prepared and name.startswith(("server/public/", "client/dist/"))) or
                    any(part.startswith(".env") or part in {"node_modules", ".local", ".git", "coverage", "artifacts"}
                        for part in path.parts)):
                continue
            source = website / path
            if not source.is_file():
                continue
            assert not path.is_absolute() and ".." not in path.parts
            assert source.resolve(strict=True) == source and source.is_relative_to(website)
            target = root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, target)
        links = []
        try:
            for folder in (("",) if prepared else ("", "client")):
                source = (website / folder / "node_modules").resolve(strict=True)
                target = root / folder / "node_modules"
                expected = json.loads((website / folder / "package-lock.json").read_text(encoding="utf-8"))["packages"]
                installed = json.loads((source / ".package-lock.json").read_text(encoding="utf-8"))["packages"]
                assert all(record.get("version") == expected.get(package, {}).get("version")
                           for package, record in installed.items())
                subprocess.run(["node", "-e", "require('fs').symlinkSync(process.argv[1],process.argv[2],'junction')",
                                source, target], check=True)
                links.append((source, target))
            if not prepared:
                subprocess.run(["node", "node_modules/vite/bin/vite.js", "build", "--logLevel", "error"],
                               cwd=root / "client", check=True)
            assert (root / "server/public/index.html").is_file()
            yield root
        finally:
            for source, link in links:
                assert link.parent.resolve(strict=True).is_relative_to(root) and link.resolve(strict=True) == source
                if os.name == "nt":
                    assert link.is_junction()
                    link.rmdir()
                else:
                    link.unlink()
            assert root.resolve(strict=True) == root and root.name.startswith("desktop-website-")


def run(args):
    website = args.website.resolve(strict=True)
    with website_copy(website, args.prepared) as root:
        sandbox = root / "server/scripts/companionSandbox.cjs"
        script = sandbox.read_text(encoding="utf-8")
        sandbox.write_text("process.stdin.once('data', () => process.emit('SIGTERM'))\n" + script, encoding="utf-8")
        # Drop the first successful history acknowledgement past Desktop's 20 s
        # deadline, after the real route has committed. Only this copy is changed.
        with (root / "server/tests/fixtures/companionLoopback.cjs").open("a", encoding="utf-8") as fixture:
            fixture.write("""
{
  const response = require('node:http').ServerResponse.prototype
  const end = response.end
  response.end = function(...args) {
    if (this.req.originalUrl === '/api/companion/v1/imports' && this.statusCode === 200 &&
        this.req.body?.rows?.some(row => row.history?.length)) {
      response.end = end
      setTimeout(() => end.apply(this, args), 22000)
      return this
    }
    return end.apply(this, args)
  }
}
""")
        env = {key: value for key, value in os.environ.items() if key.upper() in
               {"PATH", "SYSTEMROOT", "COMSPEC", "SYSTEMDRIVE", "WINDIR", "PATHEXT"}}
        env.update(MONGOMS_SYSTEM_BINARY=str(args.mongo.resolve(strict=True)), MONGOMS_RUNTIME_DOWNLOAD="0")
        for name in ("USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA", "TEMP"):
            (root / name).mkdir()
            env[name] = str(root / name)
        env["TMP"] = env["TEMP"]
        origin = f"http://127.0.0.1:{port()}"
        with subprocess.Popen(["node", sandbox, origin.split(":")[-1], "fixture"], cwd=root, env=env,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as server:
            try:
                for line in server.stdout:
                    if line.startswith("{") and json.loads(line).get("origin") == origin:
                        break
                else:
                    raise RuntimeError("Website sandbox did not start")
                subprocess.run([sys.executable, "-X", "utf8", Path(__file__).with_name("saved_work_windows_smoke.py"),
                                "--origin", origin, "--app", args.app, "--edge", args.edge, "--output", args.output,
                                "--delayed-history", *(["--storage-only"] if args.storage_only else [])],
                               check=True, timeout=480)
            finally:
                if server.poll() is None:
                    server.communicate("stop\n", timeout=60)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for option in ("app", "edge", "website", "mongo", "output"):
        parser.add_argument("--" + option, type=Path, required=True)
    parser.add_argument("--storage-only", action="store_true")
    parser.add_argument("--prepared", action="store_true", help="Read already built server/public assets without running a build")
    run(parser.parse_args())
