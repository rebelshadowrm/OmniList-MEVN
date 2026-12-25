"""Run a test process on a private Win32 desktop without switching to it."""
from contextlib import contextmanager
import ctypes as C
from ctypes import wintypes as W
from pathlib import Path
import subprocess
import uuid


class StartupInfo(C.Structure):
    _fields_ = [
        ("cb", W.DWORD), ("reserved", W.LPWSTR), ("desktop", W.LPWSTR), ("title", W.LPWSTR),
        *[(name, W.DWORD) for name in ("x", "y", "width", "height", "chars_x", "chars_y", "fill", "flags")],
        ("show", W.WORD), ("reserved_bytes", W.WORD), ("reserved_pointer", C.c_void_p),
        ("stdin", W.HANDLE), ("stdout", W.HANDLE), ("stderr", W.HANDLE),
    ]


class ProcessInfo(C.Structure):
    _fields_ = [("process", W.HANDLE), ("thread", W.HANDLE), ("pid", W.DWORD), ("tid", W.DWORD)]


class ExtendedStartupInfo(C.Structure):
    _fields_ = [("startup", StartupInfo), ("attributes", C.c_void_p)]


@contextmanager
def startup_options(kernel, name, handles):
    startup = StartupInfo(cb=C.sizeof(StartupInfo), desktop=f"WinSta0\\{name}")
    if not handles:
        yield C.byref(startup), False, 0
        return
    # Explicitly inherit only the two anonymous fixture pipes. No listening
    # socket, temporary command files or inherited console handles.
    import os
    assert len(handles) == 2 and len(set(handles)) == 2
    kernel.InitializeProcThreadAttributeList.argtypes = [C.c_void_p, W.DWORD, W.DWORD, C.POINTER(C.c_size_t)]
    kernel.UpdateProcThreadAttribute.argtypes = [C.c_void_p, W.DWORD, C.c_size_t, C.c_void_p,
                                                C.c_size_t, C.c_void_p, C.c_void_p]
    kernel.DeleteProcThreadAttributeList.argtypes = [C.c_void_p]
    size = C.c_size_t()
    kernel.InitializeProcThreadAttributeList(None, 1, 0, C.byref(size))
    attributes = C.create_string_buffer(size.value)
    if not kernel.InitializeProcThreadAttributeList(attributes, 1, 0, C.byref(size)):
        raise C.WinError(C.get_last_error())
    try:
        for handle in handles:
            assert not os.get_handle_inheritable(handle)
            os.set_handle_inheritable(handle, True)
        allowed = (W.HANDLE * len(handles))(*handles)
        if not kernel.UpdateProcThreadAttribute(attributes, 0, 0x20002, C.byref(allowed),
                                                C.sizeof(allowed), None, None):
            raise C.WinError(C.get_last_error())
        startup.cb = C.sizeof(ExtendedStartupInfo)
        extended = ExtendedStartupInfo(startup, C.cast(attributes, C.c_void_p))
        yield C.byref(extended), True, 0x80000
    finally:
        for handle in handles:
            os.set_handle_inheritable(handle, False)
        kernel.DeleteProcThreadAttributeList(attributes)


class Child:
    def __init__(self, kernel, handle, close_windows, choose_menu):
        self.kernel = kernel
        self.handle = handle
        self.close_windows = close_windows
        self.choose_menu = choose_menu

    def poll(self):
        code = W.DWORD()
        if not self.kernel.GetExitCodeProcess(self.handle, C.byref(code)):
            raise C.WinError(C.get_last_error())
        return None if code.value == 259 else code.value

    def wait(self, timeout):
        if self.kernel.WaitForSingleObject(self.handle, int(timeout * 1000)) != 0:
            raise TimeoutError("Isolated Desktop process did not stop")
        return self.poll()

    def terminate(self):
        if not self.kernel.TerminateProcess(self.handle, 1) and self.poll() is None:
            raise C.WinError(C.get_last_error())

    def close(self):
        self.close_windows()
        try:
            self.wait(5)
        except TimeoutError:
            self.terminate()
            self.wait(10)


def choose_window_menu(pid, submenu_name, menu_item, desktop=None):
    user32 = C.WinDLL("user32", use_last_error=True)
    callback_type = C.WINFUNCTYPE(W.BOOL, W.HWND, W.LPARAM)
    user32.EnumWindows.argtypes = [callback_type, W.LPARAM]
    user32.EnumDesktopWindows.argtypes = [W.HANDLE, callback_type, W.LPARAM]
    user32.GetWindowThreadProcessId.argtypes = [W.HWND, C.POINTER(W.DWORD)]
    user32.PostMessageW.argtypes = [W.HWND, W.UINT, W.WPARAM, W.LPARAM]
    user32.GetMenu.argtypes = [W.HWND]
    user32.GetMenu.restype = W.HMENU
    user32.GetSubMenu.argtypes = [W.HMENU, C.c_int]
    user32.GetSubMenu.restype = W.HMENU
    user32.GetMenuItemCount.argtypes = [W.HMENU]
    user32.GetMenuItemID.argtypes = [W.HMENU, C.c_int]
    user32.GetMenuItemID.restype = W.UINT
    user32.GetMenuStringW.argtypes = [W.HMENU, W.UINT, W.LPWSTR, C.c_int, W.UINT]

    def position(menu, label):
        for index in range(user32.GetMenuItemCount(menu)):
            buffer = C.create_unicode_buffer(256)
            user32.GetMenuStringW(menu, index, buffer, len(buffer), 0x400)  # MF_BYPOSITION
            if buffer.value.replace("&", "") == label:
                return index
        return None

    sent = False

    @callback_type
    def find(window, _):
        nonlocal sent
        owner = W.DWORD()
        user32.GetWindowThreadProcessId(window, C.byref(owner))
        if owner.value != pid or not (menu := user32.GetMenu(window)):
            return True
        if (group := position(menu, submenu_name)) is None:
            return True
        submenu = user32.GetSubMenu(menu, group)
        if (item := position(submenu, menu_item)) is None:
            return True
        command = user32.GetMenuItemID(submenu, item)
        sent = bool(user32.PostMessageW(window, 0x0111, command, 0))  # WM_COMMAND
        return False

    if desktop is None:
        user32.EnumWindows(find, 0)
    else:
        user32.EnumDesktopWindows(desktop, find, 0)
    if not sent:
        raise RuntimeError("The app window did not expose the expected native menu command")


@contextmanager
def desktop_process(command, env, inherited_handles=(), *, _fixture_name=None):
    user32 = C.WinDLL("user32", use_last_error=True)
    kernel = C.WinDLL("kernel32", use_last_error=True)
    user32.CreateDesktopW.argtypes = [W.LPCWSTR, W.LPCWSTR, C.c_void_p, W.DWORD, W.DWORD, C.c_void_p]
    user32.CreateDesktopW.restype = W.HANDLE
    user32.CloseDesktop.argtypes = [W.HANDLE]
    kernel.CreateProcessW.argtypes = [W.LPCWSTR, W.LPWSTR, C.c_void_p, C.c_void_p, W.BOOL, W.DWORD,
                                      C.c_void_p, W.LPCWSTR, C.c_void_p, C.POINTER(ProcessInfo)]
    kernel.WaitForSingleObject.argtypes = [W.HANDLE, W.DWORD]
    kernel.GetExitCodeProcess.argtypes = [W.HANDLE, C.POINTER(W.DWORD)]
    kernel.TerminateProcess.argtypes = [W.HANDLE, W.UINT]
    kernel.CloseHandle.argtypes = [W.HANDLE]

    name = _fixture_name or "OmniListFixture" + uuid.uuid4().hex
    assert name.startswith("OmniListFixture") and uuid.UUID(hex=name[15:]).hex == name[15:]
    desktop = user32.CreateDesktopW(name, None, None, 0, 0x1FF, None)
    if not desktop:
        raise C.WinError(C.get_last_error())
    try:
        exe = Path(command[0]).resolve(strict=True)
        args = C.create_unicode_buffer(subprocess.list2cmdline([str(item) for item in command]))
        environment = C.create_unicode_buffer("\0".join(f"{key}={env[key]}" for key in sorted(env, key=str.upper)) + "\0")
        info = ProcessInfo()
        with startup_options(kernel, name, inherited_handles) as (setup, inherit, flags):
            if not kernel.CreateProcessW(str(exe), args, None, None, inherit, 0x400 | flags, environment,
                                         str(exe.parent), setup, C.byref(info)):
                raise C.WinError(C.get_last_error())
        callback_type = C.WINFUNCTYPE(W.BOOL, W.HWND, W.LPARAM)
        user32.EnumDesktopWindows.argtypes = [W.HANDLE, callback_type, W.LPARAM]
        user32.GetWindowThreadProcessId.argtypes = [W.HWND, C.POINTER(W.DWORD)]
        user32.PostMessageW.argtypes = [W.HWND, W.UINT, W.WPARAM, W.LPARAM]

        @callback_type
        def close_window(window, _):
            owner = W.DWORD()
            user32.GetWindowThreadProcessId(window, C.byref(owner))
            if owner.value == info.pid:
                user32.PostMessageW(window, 0x0010, 0, 0)  # WM_CLOSE
            return True

        def choose_menu(submenu_name, menu_item):
            choose_window_menu(info.pid, submenu_name, menu_item, desktop)

        child = Child(kernel, info.process, lambda: user32.EnumDesktopWindows(desktop, close_window, 0), choose_menu)
        child.pid = info.pid
        child.desktop_name = name
        child.companion = lambda command, env, inherited_handles=(): desktop_process(
            command, env, inherited_handles, _fixture_name=name)
        def visible_window():
            handles = []
            user32.IsWindowVisible.argtypes = [W.HWND]
            @callback_type
            def visit(hwnd, _):
                owner = W.DWORD()
                user32.GetWindowThreadProcessId(hwnd, C.byref(owner))
                if owner.value == info.pid and user32.IsWindowVisible(hwnd):
                    buf = C.create_unicode_buffer(256)
                    user32.GetWindowTextW(W.HWND(hwnd), buf, 256)
                    title = buf.value
                    user32.GetClassNameW(W.HWND(hwnd), buf, 256)
                    handles.append((hwnd, title, buf.value))
                return True
            user32.EnumDesktopWindows(desktop, visit, 0)
            child.window_info = handles
            return next((hwnd for hwnd,title,_ in handles if title.startswith("OmniList")), handles[0][0] if handles else None)
        child.visible_window = visible_window
        try:
            yield child
        finally:
            if child.poll() is None:
                child.close()
            kernel.CloseHandle(info.thread)
            kernel.CloseHandle(info.process)
    finally:
        user32.CloseDesktop(desktop)
