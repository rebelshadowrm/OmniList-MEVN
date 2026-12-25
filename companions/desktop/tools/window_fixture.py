"""A disposable Tauri test build for hosts without a WebView2 debug endpoint.

The UI and native implementation come from the current source and built dist.
Only this temporary test target has a private anonymous pipe to its test parent.
"""
import argparse
from contextlib import contextmanager, ExitStack
import json
import os
from pathlib import Path
from queue import Empty, Queue
import shutil
import subprocess
import tempfile
from threading import Thread


ROOT = Path(__file__).resolve(strict=True).parents[1]


def temporary_build(target):
    assert os.name == "nt" and (ROOT / "dist/index.html").is_file(), "Build the client first"
    target = target.resolve()
    assert target.is_relative_to((ROOT / "artifacts").resolve(strict=True))
    with tempfile.TemporaryDirectory(prefix="omnilist-window-build-") as temp:
        work = Path(temp).resolve(strict=True)
        assert work.parent == Path(tempfile.gettempdir()).resolve(strict=True)
        project = work / "src-tauri"
        project.mkdir()
        for name in ("Cargo.toml", "Cargo.lock", "build.rs", "tauri.conf.json"):
            shutil.copyfile(ROOT / "src-tauri" / name, project / name)
        for name in ("dist", "src-tauri/src", "src-tauri/icons", "src-tauri/capabilities"):
            source = ROOT / name
            assert source.resolve(strict=True) == source
            assert all(not p.is_symlink() and not p.is_junction() for p in source.rglob("*"))
            shutil.copytree(source, work / name)
        with (project / "Cargo.toml").open("a", encoding="utf-8") as manifest:
            manifest.write('\n[[bin]]\nname="pilot-window"\npath="src/pilot_window.rs"\nrequired-features=["updater-pilot"]\n')
        shutil.copyfile(Path(__file__).with_suffix(".rs"), project / "src/window_fixture.rs")
        source = (project / "src/main.rs").read_text(encoding="utf-8")
        for needle, insert in [
            ("mod app_update;", "mod app_update;\nmod window_fixture;"),
            ("let builder = tauri::Builder::default();", """
    assert!(updater.fixture(), "This test binary requires a disposable --update-pilot profile");
    let builder = tauri::Builder::default().on_page_load(window_fixture::attach);"""),
            (".invoke_handler(tauri::generate_handler![",
             ".invoke_handler(tauri::generate_handler![\n            window_fixture::fixture_result,"),
        ]:
            assert source.count(needle) == 1
            source = source.replace(needle, insert)
        (project / "src/pilot_window.rs").write_text(source, encoding="utf-8")
        env = dict(os.environ, CARGO_NET_OFFLINE="true")
        env.pop("TAURI_CONFIG", None)
        subprocess.run(["cargo", "build", "--locked", "--offline", "--release", "--bin", "pilot-window",
                        "--no-default-features", "--features", "updater-pilot,custom-protocol",
                        "--target-dir", target, "-j", "3", "--quiet"], check=True, cwd=project, env=env)
        assert (target / "release/pilot-window.exe").is_file()


@contextmanager
def window_with_pipes(command, env):
    import msvcrt
    from isolated_windows_desktop import desktop_process
    from library_ui_smoke import Browser

    class FixtureWindow(Browser):
        def __init__(self, writer, reader):
            self.writer = writer
            self.messages = Queue()

            def receive():
                try:
                    for message in reader:
                        self.messages.put(json.loads(message))
                finally:
                    self.messages.put(None)

            Thread(target=receive, daemon=True).start()

        def evaluate(self, expression):
            script = expression.strip().rstrip(";")
            self.writer.write((json.dumps(script) + "\n").encode())
            self.writer.flush()
            try:
                message = self.messages.get(timeout=55)
            except Empty:
                raise TimeoutError("The isolated WebView did not return a result") from None
            if message is None:
                raise RuntimeError("The isolated WebView closed unexpectedly")
            if "error" in message:
                raise RuntimeError("WebView expression failed: " + message["error"])
            return message.get("value")

    assert len(command) == 5 and command[1] == "--data" and command[3] == "--update-pilot"
    assert command[4].startswith("http://127.0.0.1:")
    scratch = Path(env["TEMP"]).resolve(strict=True)
    for path in (command[0], command[2], env["WEBVIEW2_USER_DATA_FOLDER"], env["RENPY_PATH_TO_SAVES"]):
        assert Path(path).resolve(strict=True).is_relative_to(scratch)
    with ExitStack() as stack:
        def pipe():
            reader, writer = os.pipe()
            return (stack.enter_context(os.fdopen(reader, "rb")),
                    stack.enter_context(os.fdopen(writer, "wb")))

        child_reader, writer = pipe()
        reader, child_writer = pipe()
        handles = [msvcrt.get_osfhandle(stream.fileno()) for stream in (child_reader, child_writer)]
        private = dict(env, OMNILIST_FIXTURE_READ=str(handles[0]), OMNILIST_FIXTURE_WRITE=str(handles[1]))
        with desktop_process(command, private, inherited_handles=handles) as process:
            child_reader.close()
            child_writer.close()
            window=FixtureWindow(writer,reader)
            window.process=process
            yield window


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", type=Path, required=True)
    temporary_build(parser.parse_args().target)
