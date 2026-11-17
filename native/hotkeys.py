"""
Listen-only global hotkey router & pynput listener (Session 2b §2.3, INTERFACES.md §3, §7).

Defaults:
  - ptt:       `F8`            -> `ptt_down` / `ptt_up`
  - dictate:   `Alt+F8`        -> `dictate_down` / `dictate_up`
  - interrupt: `Ctrl+F8`       -> `interrupt`
  - emergency: `Ctrl+Shift+F8` -> `emergency`

Exact modifier matching ensures `Alt+F8` triggers `dictate_down` (never `ptt_down`),
and releasing `F8` emits `dictate_up` even if `Alt` was released slightly earlier.
Bare `Esc` is rejected so normal app Escape behavior is never polluted.

Architectural lock D2: Python NEVER imports or touches audio devices.
"""

from __future__ import annotations

from typing import Any, Callable

from pynput import keyboard

MODIFIER_ALIASES: dict[str, str] = {
    "ctrl": "ctrl",
    "control": "ctrl",
    "ctrl_l": "ctrl",
    "ctrl_r": "ctrl",
    "alt": "alt",
    "alt_l": "alt",
    "alt_r": "alt",
    "alt_gr": "alt",
    "menu": "alt",
    "shift": "shift",
    "shift_l": "shift",
    "shift_r": "shift",
    "win": "win",
    "cmd": "win",
    "cmd_l": "win",
    "cmd_r": "win",
    "super": "win",
}

MODIFIERS = frozenset({"ctrl", "alt", "shift", "win"})


def parse_hotkey_spec(spec: str) -> tuple[frozenset[str], str] | None:
    """Parse e.g. `'Ctrl+Shift+F8'` -> `(frozenset({'ctrl', 'shift'}), 'f8')`."""
    if not isinstance(spec, str) or not spec.strip():
        return None
    parts = [p.strip().lower() for p in spec.split("+") if p.strip()]
    if not parts:
        return None

    mods: set[str] = set()
    trigger: str | None = None
    for token in parts:
        if token in MODIFIER_ALIASES:
            mods.add(MODIFIER_ALIASES[token])
        else:
            norm = "esc" if token == "escape" else token
            trigger = norm

    if not trigger:
        return None
    # Never bind bare Escape (fires in every app).
    if trigger == "esc" and len(mods) == 0:
        return None
    return frozenset(mods), trigger


def normalize_pynput_key(key: Any) -> str | None:
    """Normalize a pynput `Key` or `KeyCode` into a canonical lowercase token."""
    if isinstance(key, keyboard.Key):
        name = (key.name or "").lower()
        if name in MODIFIER_ALIASES:
            return MODIFIER_ALIASES[name]
        if name == "escape":
            return "esc"
        return name or None

    if isinstance(key, keyboard.KeyCode):
        if key.char and len(key.char) == 1 and key.char.isprintable():
            return key.char.lower()
        vk = getattr(key, "vk", None)
        if isinstance(vk, int):
            if 0x70 <= vk <= 0x87:  # VK_F1 .. VK_F24
                return f"f{vk - 0x6F}"
            if 0x41 <= vk <= 0x5A:  # A .. Z (when Ctrl/Alt suppresses char)
                return chr(vk).lower()
            if 0x30 <= vk <= 0x39:  # 0 .. 9
                return chr(vk)
            if vk in (0x11, 0xA2, 0xA3):
                return "ctrl"
            if vk in (0x12, 0xA4, 0xA5):
                return "alt"
            if vk in (0x10, 0xA0, 0xA1):
                return "shift"
            if vk == 0x1B:
                return "esc"
    return None


class HotkeyRouter:
    """Pure state machine mapping normalized key press/release tokens to NERO hotkey events."""

    def __init__(self, hotkeys_cfg: dict[str, str] | None = None) -> None:
        self._bindings: dict[str, tuple[frozenset[str], str]] = {}
        self._held_mods: set[str] = set()
        self._down_keys: set[str] = set()
        self._active_hold: tuple[str, str] | None = None  # ("ptt" | "dictate", trigger_key)
        self.update_config(
            hotkeys_cfg
            or {
                "ptt": "F8",
                "dictate": "Alt+F8",
                "interrupt": "Ctrl+F8",
                "emergency": "Ctrl+Shift+F8",
            }
        )

    def update_config(self, hotkeys_cfg: dict[str, Any] | None) -> None:
        if not isinstance(hotkeys_cfg, dict):
            return
        parsed: dict[str, tuple[frozenset[str], str]] = {}
        for action in ("ptt", "dictate", "interrupt", "emergency"):
            raw = hotkeys_cfg.get(action)
            if isinstance(raw, str):
                spec = parse_hotkey_spec(raw)
                if spec is not None:
                    parsed[action] = spec
        self._bindings = parsed

    def reset(self) -> None:
        self._held_mods.clear()
        self._down_keys.clear()
        self._active_hold = None

    def on_press(self, token: str | None) -> list[str]:
        if not token:
            return []
        if token in MODIFIERS:
            self._held_mods.add(token)
            return []

        # Suppress OS key auto-repeat while the trigger key is already down.
        if token in self._down_keys:
            return []
        self._down_keys.add(token)

        current_mods = frozenset(self._held_mods)
        for action in ("emergency", "interrupt", "dictate", "ptt"):
            binding = self._bindings.get(action)
            if binding is None:
                continue
            req_mods, req_key = binding
            if req_key == token and req_mods == current_mods:
                if action in ("ptt", "dictate"):
                    self._active_hold = (action, token)
                    return [f"{action}_down"]
                return [action]
        return []

    def on_release(self, token: str | None) -> list[str]:
        if not token:
            return []
        if token in MODIFIERS:
            self._held_mods.discard(token)
            return []

        self._down_keys.discard(token)
        if self._active_hold is not None and self._active_hold[1] == token:
            action = self._active_hold[0]
            self._active_hold = None
            return [f"{action}_up"]
        return []


class GlobalHotkeyListener:
    """Background listen-only (`suppress=False`) pynput keyboard hook."""

    def __init__(
        self,
        on_hotkey: Callable[[str], None],
        hotkeys_cfg: dict[str, str] | None = None,
    ) -> None:
        self._on_hotkey = on_hotkey
        self.router = HotkeyRouter(hotkeys_cfg)
        self._listener: keyboard.Listener | None = None

    def update_config(self, hotkeys_cfg: dict[str, Any] | None) -> None:
        self.router.update_config(hotkeys_cfg)

    def start(self) -> None:
        if self._listener is not None:
            return

        def _handle_press(k: Any) -> None:
            tok = normalize_pynput_key(k)
            for evt in self.router.on_press(tok):
                self._on_hotkey(evt)

        def _handle_release(k: Any) -> None:
            tok = normalize_pynput_key(k)
            for evt in self.router.on_release(tok):
                self._on_hotkey(evt)

        self._listener = keyboard.Listener(
            on_press=_handle_press,
            on_release=_handle_release,
            suppress=False,
        )
        self._listener.daemon = True
        self._listener.start()

    def stop(self) -> None:
        if self._listener is not None:
            try:
                self._listener.stop()
            except Exception:
                pass
            self._listener = None
        self.router.reset()
