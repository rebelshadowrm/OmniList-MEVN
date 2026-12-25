"""Read and operate one isolated Desktop window through Win32 accessibility."""
from contextlib import contextmanager, ExitStack
import json
import msvcrt
import os
from pathlib import Path
from queue import Empty, Queue
import shutil
from threading import Thread
import time

from isolated_windows_desktop import desktop_process


class DesktopUI:
    def __init__(self, writer, reader):
        self.writer = writer
        self.queue = Queue()

        def receive():
            try:
                for line in reader:
                    self.queue.put(json.loads(line))
            finally:
                self.queue.put(None)
        Thread(target=receive, daemon=True).start()

    def request(self, op, name="", value="", kind=""):
        message = dict(op=op, name=name, value=value, type=kind)
        self.writer.write((json.dumps(message) + "\n").encode())
        self.writer.flush()
        try:
            response = self.queue.get(timeout=20)
        except Empty:
            raise TimeoutError("UI Automation timed out") from None
        if response is None:
            raise RuntimeError("Accessibility helper closed")
        if response.get("error"):
            raise RuntimeError(response["error"])
        return response

    def wait(self, predicate, timeout=18):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                result = predicate()
                if result:
                    return result
            except RuntimeError:
                pass  # Vue may have replaced an element while enumerating the tree.
            time.sleep(0.12)
        raise TimeoutError("Expected control unavailable")

    def items(self):
        # UI Automation may return unnamed or stale nodes during a grid redraw.
        def named():
            rows = self.request("list").get("items") or []
            if isinstance(rows, dict):
                rows = [rows]
            return [row for row in rows if isinstance(row, dict) and isinstance(row.get("name"), str)]
        return self.wait(named)

    def text(self):
        return "\n".join(row["name"] for row in self.items())

    def expect(self, *names):
        def ready():
            text = self.text()
            return all(name in text for name in names)
        self.wait(ready)

    def button(self, name):
        self.wait(lambda: any(item["name"] == name and item["type"] == "Button" and item["enabled"]
                              for item in self.items()))
        self.request("invoke", name, kind="Button")

    def toggle(self, label):
        self.wait(lambda: any(item["name"].strip() == label and item["type"] == "CheckBox" and item["enabled"]
                              for item in self.items()))
        self.request("toggle", label, kind="CheckBox")

    def input(self, label, value):
        # The previous filter may have removed a result during enumeration.
        # Retry setting the same value only, never a mutating button press.
        self.wait(lambda: self.request("set", label, value))

    def select(self, label, option):
        self.wait(lambda: self.request("select", label, option, "ComboBox"))


@contextmanager
def accessible_window(command, env, *, hosted=False):
    expected_title = "OmniList Desktop - Hosted" if hosted else "OmniList Desktop - This PC"
    with desktop_process(command, env) as process, ExitStack() as stack:
        handle = None
        for _ in range(100):
            if process.poll() is not None:
                raise RuntimeError("Desktop closed before displaying its window")
            handle = process.visible_window()
            if handle and any(hwnd == handle and title == expected_title
                              for hwnd, title, _ in process.window_info):
                break
            time.sleep(0.1)
        else:
            raise TimeoutError("Desktop window unavailable")

        def pipe():
            read, write = os.pipe()
            return stack.enter_context(os.fdopen(read, "rb")), stack.enter_context(os.fdopen(write, "wb"))
        child_input, writer = pipe()
        reader, child_output = pipe()
        handles = [msvcrt.get_osfhandle(stream.fileno()) for stream in (child_input, child_output)]
        environment = dict(env, OMNILIST_UI_READ=str(handles[0]), OMNILIST_UI_WRITE=str(handles[1]),
                           OMNILIST_UI_WINDOW=str(handle), OMNILIST_UI_PID=str(process.pid),
                           OMNILIST_UI_TITLE=expected_title)
        args = [shutil.which("powershell.exe"), "-NoProfile", "-WindowStyle", "Hidden", "-NonInteractive",
                "-File", Path(__file__).with_suffix(".ps1").resolve(strict=True)]
        with process.companion(args, environment, handles) as helper:
            child_input.close()
            child_output.close()
            try:
                yield DesktopUI(writer, reader)
            finally:
                if helper.poll() is None:
                    try:
                        writer.write(b"quit\n")
                        writer.flush()
                        helper.wait(5)
                    except (BrokenPipeError, TimeoutError):
                        pass
