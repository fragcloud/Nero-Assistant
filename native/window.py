"""
Foreground window sentinel, privacy blacklist matcher, UIPI elevation check,
and Hold-to-Paste dictation helper (Session 2b §2.4, §2.5).

Architectural lock D2: Python NEVER imports or touches audio devices.
"""

from __future__ import annotations

import ctypes
from ctypes import wintypes
import re
import time
from typing import Any, Callable

import psutil
import pyperclip
from pynput.keyboard import Controller as KeyController, Key

# Coarse foreground process -> category map (used as hint for S3 observer).
CATEGORY_BY_PROCESS: dict[str, str] = {
    "code.exe": "coding",
    "cursor.exe": "coding",
    "windsurf.exe": "coding",
    "devenv.exe": "coding",
    "idea64.exe": "coding",
    "pycharm64.exe": "coding",
    "webstorm64.exe": "coding",
    "sublime_text.exe": "coding",
    "notepad++.exe": "coding",
    "zed.exe": "coding",
    "windowsterminal.exe": "terminal",
    "wt.exe": "terminal",
    "powershell.exe": "terminal",
    "pwsh.exe": "terminal",
    "cmd.exe": "terminal",
    "alacritty.exe": "terminal",
    "wezterm-gui.exe": "terminal",
    "mintty.exe": "terminal",
    "chrome.exe": "browser",
    "brave.exe": "browser",
    "msedge.exe": "browser",
    "firefox.exe": "browser",
    "opera.exe": "browser",
    "vivaldi.exe": "browser",
    "arc.exe": "browser",
    "spotify.exe": "media",
    "vlc.exe": "media",
    "mpv.exe": "media",
    "obs64.exe": "media",
    "discord.exe": "communication",
    "slack.exe": "communication",
    "teams.exe": "communication",
    "ms-teams.exe": "communication",
    "telegram.exe": "communication",
    "whatsapp.exe": "communication",
    "zoom.exe": "communication",
    "winword.exe": "documents",
    "excel.exe": "documents",
    "powerpnt.exe": "documents",
    "notepad.exe": "documents",
    "obsidian.exe": "documents",
    "notion.exe": "documents",
    "acrobat.exe": "documents",
}

VK_MENU = 0x12
VK_LMENU = 0xA4
VK_RMENU = 0xA5
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
TOKEN_QUERY = 0x0008
TOKEN_ELEVATION_CLASS = 20


class _LASTINPUTINFO(ctypes.Structure):
    _fields_ = [
        ("cbSize", wintypes.UINT),
        ("dwTime", wintypes.DWORD),
    ]


class _TOKEN_ELEVATION(ctypes.Structure):
    _fields_ = [
        ("TokenIsElevated", wintypes.DWORD),
    ]


def infer_category(process_name: str) -> str:
    proc = (process_name or "").strip().lower()
    if not proc:
        return "other"
    if proc in CATEGORY_BY_PROCESS:
        return CATEGORY_BY_PROCESS[proc]
    if any(tag in proc for tag in ("steam", "valorant", "genshin", "cs2", "dota", "minecraft")):
        return "gaming"
    return "other"


def get_idle_seconds() -> float:
    """Return seconds since the last user keyboard/mouse input via Win32 GetLastInputInfo."""
    try:
        user32 = ctypes.windll.user32
        kernel32 = ctypes.windll.kernel32
        lii = _LASTINPUTINFO()
        lii.cbSize = ctypes.sizeof(_LASTINPUTINFO)
        if not user32.GetLastInputInfo(ctypes.byref(lii)):
            return 0.0
        # GetTickCount wraps every 49.7 days; mask to 32-bit unsigned to match dwTime.
        now_tick = kernel32.GetTickCount() & 0xFFFFFFFF
        elapsed_ms = (now_tick - (lii.dwTime & 0xFFFFFFFF)) & 0xFFFFFFFF
        return round(max(0.0, elapsed_ms / 1000.0), 2)
    except Exception:
        return 0.0


def get_foreground_window() -> dict[str, Any] | None:
    """Query the active Win32 foreground window, owning process, bounds, and idle time."""
    try:
        user32 = ctypes.windll.user32
        hwnd = user32.GetForegroundWindow()
        if not hwnd:
            return None

        length = user32.GetWindowTextLengthW(hwnd)
        title = ""
        if length > 0:
            buf = ctypes.create_unicode_buffer(length + 1)
            user32.GetWindowTextW(hwnd, buf, length + 1)
            title = buf.value or ""

        pid = wintypes.DWORD(0)
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        proc_id = int(pid.value)

        process_name = ""
        if proc_id > 0:
            try:
                process_name = psutil.Process(proc_id).name() or ""
            except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
                process_name = ""

        rect = wintypes.RECT()
        bounds = None
        if user32.GetWindowRect(hwnd, ctypes.byref(rect)):
            w = max(0, int(rect.right - rect.left))
            h = max(0, int(rect.bottom - rect.top))
            if w > 0 and h > 0:
                bounds = {
                    "left": int(rect.left),
                    "top": int(rect.top),
                    "width": w,
                    "height": h,
                }

        app = re.sub(r"\.exe$", "", process_name, flags=re.IGNORECASE) if process_name else "unknown"
        return {
            "hwnd": int(hwnd),
            "pid": proc_id,
            "app": app,
            "process": process_name,
            "title": title,
            "category_hint": infer_category(process_name),
            "idle_sec": get_idle_seconds(),
            "bounds": bounds,
        }
    except Exception:
        return None


def match_privacy_blacklist(window_info: dict[str, Any] | None, privacy_cfg: dict[str, Any] | None) -> str | None:
    """
    Check foreground window against process_blacklist and case-insensitive title_patterns.
    Fails closed (`"no_foreground_window"`) if `window_info` is None.
    Returns None when safe, or a short reason string when blocked.
    """
    if window_info is None:
        return "no_foreground_window"

    cfg = privacy_cfg or {}
    proc_list = cfg.get("process_blacklist") or []
    title_patterns = cfg.get("title_patterns") or []

    proc = str(window_info.get("process") or "").strip().lower()
    proc_stem = re.sub(r"\.exe$", "", proc)
    title = str(window_info.get("title") or "")

    for raw_entry in proc_list:
        entry = str(raw_entry or "").strip().lower()
        if not entry:
            continue
        entry_stem = re.sub(r"\.exe$", "", entry)
        if proc and (proc == entry or proc_stem == entry_stem):
            return f"process:{entry}"

    for raw_pat in title_patterns:
        pat = str(raw_pat or "").strip()
        if not pat:
            continue
        try:
            matched = re.search(pat, title, flags=re.IGNORECASE) is not None
        except re.error:
            matched = pat.lower() in title.lower()
        if matched:
            return f"title:{pat}"

    return None


def _is_process_handle_elevated(proc_handle: int) -> bool | None:
    advapi32 = ctypes.windll.advapi32
    kernel32 = ctypes.windll.kernel32
    token = wintypes.HANDLE()
    if not advapi32.OpenProcessToken(proc_handle, TOKEN_QUERY, ctypes.byref(token)):
        return None
    try:
        elevation = _TOKEN_ELEVATION()
        ret_len = wintypes.DWORD(0)
        ok = advapi32.GetTokenInformation(
            token,
            TOKEN_ELEVATION_CLASS,
            ctypes.byref(elevation),
            ctypes.sizeof(elevation),
            ctypes.byref(ret_len),
        )
        if not ok:
            return None
        return bool(elevation.TokenIsElevated)
    finally:
        kernel32.CloseHandle(token)


def _is_self_elevated() -> bool:
    try:
        kernel32 = ctypes.windll.kernel32
        current = kernel32.GetCurrentProcess()
        res = _is_process_handle_elevated(current)
        return bool(res)
    except Exception:
        return False


def is_window_uipi_blocked(fg_pid: int) -> bool:
    """
    Return True if the foreground process is elevated while NERO's helper is not,
    meaning Windows UIPI will silently drop synthesized Ctrl+V keystrokes.
    """
    if fg_pid <= 0:
        return False
    if _is_self_elevated():
        return False
    try:
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(fg_pid))
        if not handle:
            # Access denied on OpenProcess for a standard user usually indicates an elevated/system process.
            return True
        try:
            elevated = _is_process_handle_elevated(handle)
            return True if elevated is None else elevated
        finally:
            kernel32.CloseHandle(handle)
    except Exception:
        return True


def _default_is_alt_down() -> bool:
    try:
        user32 = ctypes.windll.user32
        for vk in (VK_MENU, VK_LMENU, VK_RMENU):
            if user32.GetAsyncKeyState(vk) & 0x8000:
                return True
        return False
    except Exception:
        return False


def _default_release_alt() -> None:
    kb = KeyController()
    for alt_key in (Key.alt, Key.alt_l, Key.alt_r):
        try:
            kb.release(alt_key)
        except Exception:
            pass


def _default_send_ctrl_v() -> bool:
    try:
        kb = KeyController()
        with kb.pressed(Key.ctrl):
            kb.press("v")
            kb.release("v")
        return True
    except Exception:
        return False


def paste_text_into_foreground(
    text: str,
    privacy_cfg: dict[str, Any] | None = None,
    *,
    get_fg_fn: Callable[[], dict[str, Any] | None] = get_foreground_window,
    is_alt_down_fn: Callable[[], bool] = _default_is_alt_down,
    release_alt_fn: Callable[[], None] = _default_release_alt,
    send_ctrl_v_fn: Callable[[], bool] = _default_send_ctrl_v,
    clipboard_get_fn: Callable[[], str] = pyperclip.paste,
    clipboard_set_fn: Callable[[str], None] = pyperclip.copy,
    is_uipi_fn: Callable[[int], bool] = is_window_uipi_blocked,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> dict[str, Any]:
    """
    Execute the 5-step Hold-to-Paste Dictation flow (Session 2b §2.4):
      1. Privacy blacklist check on foreground window (`privacy_blocked`).
      2. Modifier release guard (poll VK_MENU up to 300ms + explicit Alt key-up).
      3. Back up current text clipboard & copy `text` via pyperclip.
      4. UIPI elevation check: if elevated, keep `text` in clipboard (`clipboard_only: True`).
      5. Synthesize Ctrl+V, wait 150ms, restore previous clipboard, return `ok: True`.
    """
    fg = get_fg_fn()
    blocked_reason = match_privacy_blacklist(fg, privacy_cfg)
    if blocked_reason is not None:
        return {"ok": False, "error": "privacy_blocked"}

    # Step 2: Poll Alt modifier up to 300ms and send explicit Alt key-up.
    waited_sec = 0.0
    step_sec = 0.015
    while waited_sec < 0.300 and is_alt_down_fn():
        sleep_fn(step_sec)
        waited_sec += step_sec
    release_alt_fn()

    # Step 3: Back up text clipboard (best effort) and write dictated text.
    had_backup = False
    previous_clipboard = ""
    try:
        prev = clipboard_get_fn()
        if isinstance(prev, str):
            previous_clipboard = prev
            had_backup = True
    except Exception:
        had_backup = False

    try:
        clipboard_set_fn(str(text))
    except Exception as exc:
        return {"ok": False, "error": f"clipboard_error:{exc}"}

    # Step 4: Check UIPI elevation on foreground window.
    fg_pid = int(fg.get("pid") or 0) if fg else 0
    if is_uipi_fn(fg_pid):
        return {"ok": True, "clipboard_only": True}

    # Step 5: Synthesize Ctrl+V, wait 150ms, and restore previous clipboard.
    sent = send_ctrl_v_fn()
    if not sent:
        return {"ok": True, "clipboard_only": True}

    sleep_fn(0.150)
    if had_backup:
        try:
            clipboard_set_fn(previous_clipboard)
        except Exception:
            pass

    return {"ok": True}


class WindowSentinel:
    """Tracks foreground window changes and emits on change + every `heartbeat_sec`."""

    def __init__(
        self,
        *,
        heartbeat_sec: float = 2.0,
        get_fg_fn: Callable[[], dict[str, Any] | None] = get_foreground_window,
    ) -> None:
        self.heartbeat_sec = heartbeat_sec
        self._get_fg = get_fg_fn
        self._last_key: tuple[str, str] | None = None
        self._last_emit_ts: float = 0.0
        self.latest: dict[str, Any] | None = None

    def poll(self, now: float) -> dict[str, Any] | None:
        fg = self._get_fg()
        if fg is None:
            return None
        self.latest = fg
        key = (str(fg.get("process") or ""), str(fg.get("title") or ""))
        changed = key != self._last_key
        due = (now - self._last_emit_ts) >= self.heartbeat_sec
        if changed or due:
            self._last_key = key
            self._last_emit_ts = now
            return {
                "type": "window",
                "app": fg.get("app") or "unknown",
                "process": fg.get("process") or "",
                "title": fg.get("title") or "",
                "category_hint": fg.get("category_hint") or "other",
                "idle_sec": float(fg.get("idle_sec") or 0.0),
            }
        return None
