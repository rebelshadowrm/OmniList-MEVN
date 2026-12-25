"""Keep synthetic CLI profiles, save discovery and runtime files in scratch."""
import os
from pathlib import Path
import tempfile


def cli_environment(scratch: Path):
    scratch = scratch.resolve(strict=True)
    assert scratch.parent == Path(tempfile.gettempdir()).resolve(strict=True)
    env = {key: value for key, value in os.environ.items() if key.upper() in {
        "PATH", "WINDIR", "SYSTEMROOT", "SYSTEMDRIVE", "PATHEXT", "COMSPEC"}}
    for name in ("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "RENPY_PATH_TO_SAVES"):
        path = scratch / name
        path.mkdir(exist_ok=True)
        assert path.resolve(strict=True) == path
        env[name] = str(path)
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    return env
