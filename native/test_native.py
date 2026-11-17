"""
Unit tests for NERO 3.1 Python native modules (`native/test_native.py` — Session 2b §7, §8).

Verifies:
  - Architectural lock D2: zero audio imports anywhere in `native/` and `sounddevice` absent.
  - 160x90 grayscale diff math, <= 2 FPS Live rate cap, settle frame, and static=0 frames.
  - Privacy blacklist matcher (process + title regex, fail-closed on None) and buffer purge on match.
  - Exact-modifier hotkey routing (`F8` vs `Alt+F8` vs `Ctrl+F8` vs `Ctrl+Shift+F8`, bare `Esc` rejected).
  - Hold-to-Paste dictation helper (privacy block, Alt release guard, clipboard backup/restore, UIPI fallback).
"""

from __future__ import annotations

import ast
import importlib.util
from pathlib import Path
import unittest

import numpy as np
from PIL import Image

from hotkeys import HotkeyRouter, parse_hotkey_spec
from main import decode_binary_frame, encode_binary_frame
from screen_cap import (
    ScreenCaptureEngine,
    compute_frame_diff,
    compute_gray_thumbnail,
    encode_jpeg,
)
from window import match_privacy_blacklist, paste_text_into_foreground

FORBIDDEN_AUDIO_MODULES = {"sounddevice", "pyaudio", "winsound", "wave", "soundcard", "simpleaudio"}


def make_rgb_frame(width: int, height: int, rgb_tuple: tuple[int, int, int]) -> tuple[bytes, int, int]:
    img = Image.new("RGB", (width, height), color=rgb_tuple)
    return img.tobytes(), width, height


class NativeArchitectureAndAudioLockTest(unittest.TestCase):
    def test_sounddevice_is_not_installed_and_no_audio_imports_exist(self) -> None:
        self.assertIsNone(
            importlib.util.find_spec("sounddevice"),
            "sounddevice must NOT be installed in .venv (D2 browser-only audio)",
        )
        native_dir = Path(__file__).resolve().parent
        for py_file in native_dir.glob("*.py"):
            if py_file.name.startswith("test_"):
                continue
            tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        root_mod = alias.name.split(".")[0]
                        self.assertNotIn(root_mod, FORBIDDEN_AUDIO_MODULES, f"Forbidden audio import in {py_file.name}")
                elif isinstance(node, ast.ImportFrom) and node.module:
                    root_mod = node.module.split(".")[0]
                    self.assertNotIn(root_mod, FORBIDDEN_AUDIO_MODULES, f"Forbidden audio import in {py_file.name}")


class ScreenCaptureAndPrivacyTest(unittest.TestCase):
    def test_160x90_thumbnail_and_diff_math(self) -> None:
        black_rgb, w, h = make_rgb_frame(640, 360, (0, 0, 0))
        white_rgb, _, _ = make_rgb_frame(640, 360, (255, 255, 255))

        t_black = compute_gray_thumbnail(black_rgb, w, h)
        t_white = compute_gray_thumbnail(white_rgb, w, h)

        self.assertEqual(t_black.shape, (90, 160))
        self.assertAlmostEqual(compute_frame_diff(t_black, t_black), 0.0, places=5)
        self.assertAlmostEqual(compute_frame_diff(t_black, t_white), 1.0, places=5)

        jpeg, out_w, out_h = encode_jpeg(white_rgb, 1920 * 0 + w, h, max_dim=320, quality=75)
        self.assertEqual(out_w, 320)
        self.assertEqual(out_h, 180)
        self.assertTrue(jpeg.startswith(b"\xff\xd8"))

    def test_static_screen_sends_zero_frames_and_moving_caps_at_2fps_with_settle(self) -> None:
        current_color = [(20, 20, 20)]
        fg_state = [{"app": "code", "process": "Code.exe", "title": "editor.ts - VS Code", "pid": 100}]

        engine = ScreenCaptureEngine(
            grab_fn=lambda _scope, _fg: make_rgb_frame(640, 360, current_color[0]),
            get_fg_fn=lambda: fg_state[0],
        )
        engine.set_enabled(True)

        # t=0.0s: initial frame sends once
        _, frames_t0 = engine.step(0.0)
        self.assertEqual(len(frames_t0), 1)

        # Static screen across 10 ticks at 5 FPS (2 seconds) -> 0 frames sent!
        sent_static = 0
        for i in range(1, 11):
            _, bin_frames = engine.step(i * 0.2)
            sent_static += len(bin_frames)
        self.assertEqual(sent_static, 0, "Static screen must emit 0 Live frames")

        # Continuous motion every 200ms (5 FPS) across 2.0 seconds -> capped at <= 2 FPS (at most 4 frames in 2s)!
        sent_moving = 0
        for step_idx in range(11, 21):
            t = step_idx * 0.2
            shade = (step_idx * 25) % 255
            current_color[0] = (shade, 255 - shade, (shade * 3) % 255)
            _, bin_frames = engine.step(t)
            sent_moving += len(bin_frames)
        self.assertLessEqual(sent_moving, 4, f"Expected <= 4 frames in 2s at 2 FPS cap, got {sent_moving}")
        self.assertGreaterEqual(sent_moving, 3)

        # Motion happens during rate-limit window, then stops -> settle frame emitted after settle_ms (300ms)!
        # Force a send at t=10.0, then a change at t=10.2 (rate-limited), then static at t=10.4 & t=10.6 -> settle!
        current_color[0] = (10, 10, 10)
        _, f1 = engine.step(10.0)
        self.assertEqual(len(f1), 1)

        current_color[0] = (240, 240, 240)
        _, f_ratelimited = engine.step(10.2)
        self.assertEqual(len(f_ratelimited), 0, "Frame within 0.5s window must be rate-limited")

        # Now screen stays static at (240, 240, 240); at t=10.6 (>= 0.3s settle & >= 0.5s since 10.0) settle frame fires!
        _, f_settle = engine.step(10.6)
        self.assertEqual(len(f_settle), 1, "Settle frame must send final resting state")

        # Subsequent static tick sends 0 frames
        _, f_after = engine.step(10.8)
        self.assertEqual(len(f_after), 0)

    def test_privacy_blacklist_purges_buffer_and_blocks_full_frame(self) -> None:
        privacy_cfg = {
            "process_blacklist": ["1password.exe", "keepassxc.exe"],
            "title_patterns": ["Incognito", "InPrivate", "Penyamaran"],
        }
        self.assertEqual(match_privacy_blacklist(None, privacy_cfg), "no_foreground_window")
        self.assertIsNotNone(match_privacy_blacklist({"process": "1Password.exe", "title": "Vault"}, privacy_cfg))
        self.assertIsNotNone(
            match_privacy_blacklist({"process": "chrome.exe", "title": "New Tab - Google Chrome (Incognito)"}, privacy_cfg)
        )
        self.assertIsNone(match_privacy_blacklist({"process": "notepad.exe", "title": "Notes"}, privacy_cfg))

        fg = [{"app": "notepad", "process": "notepad.exe", "title": "Notes", "pid": 123}]
        engine = ScreenCaptureEngine(
            grab_fn=lambda _s, _f: make_rgb_frame(800, 450, (80, 120, 200)),
            get_fg_fn=lambda: fg[0],
        )
        engine.set_enabled(True)
        engine.step(1.0)
        self.assertIsNotNone(engine.latest_frame)

        # Switch foreground window to blacklisted app -> buffer immediately purged & paused="privacy"
        fg[0] = {"app": "1Password", "process": "1Password.exe", "title": "Unlock", "pid": 999}
        events, frames = engine.step(1.2)
        self.assertEqual(len(frames), 0)
        self.assertIsNone(engine.latest_frame, "Single frame buffer must be purged on blacklist match")
        self.assertEqual(events[0]["paused"], "privacy")

        err_msg, jpeg = engine.handle_get_full_frame("req-1", 1.3)
        self.assertIsNone(jpeg)
        self.assertEqual(err_msg, {"type": "full_frame_error", "id": "req-1", "code": "privacy_blocked"})

        # Switch back to clean window -> resumes cleanly and serves full_frame
        fg[0] = {"app": "notepad", "process": "notepad.exe", "title": "Notes", "pid": 123}
        resume_events, _ = engine.step(2.0)
        self.assertEqual(resume_events[0], {"type": "screen_status", "enabled": True})
        header, full_jpeg = engine.handle_get_full_frame("req-2", 2.1)
        self.assertIsNotNone(full_jpeg)
        self.assertEqual(header["kind"], "full_frame")
        self.assertEqual(header["id"], "req-2")


class HotkeysAndPasteHelperTest(unittest.TestCase):
    def test_hotkey_router_distinguishes_f8_alt_f8_ctrl_f8_and_emergency(self) -> None:
        self.assertIsNone(parse_hotkey_spec("Esc"), "Bare Esc must be rejected")
        router = HotkeyRouter()

        # Plain F8 -> ptt_down / ptt_up (ignoring auto-repeat)
        self.assertEqual(router.on_press("f8"), ["ptt_down"])
        self.assertEqual(router.on_press("f8"), [])
        self.assertEqual(router.on_release("f8"), ["ptt_up"])

        # Alt+F8 -> dictate_down; releasing Alt BEFORE F8 still emits dictate_up when F8 releases!
        self.assertEqual(router.on_press("alt"), [])
        self.assertEqual(router.on_press("f8"), ["dictate_down"])
        self.assertEqual(router.on_release("alt"), [])
        self.assertEqual(router.on_release("f8"), ["dictate_up"])

        # Ctrl+F8 -> interrupt; Ctrl+Shift+F8 -> emergency
        router.on_press("ctrl")
        self.assertEqual(router.on_press("f8"), ["interrupt"])
        router.on_release("f8")
        router.on_press("shift")
        self.assertEqual(router.on_press("f8"), ["emergency"])
        router.on_release("f8")
        router.on_release("shift")
        router.on_release("ctrl")

    def test_paste_helper_alt_guard_clipboard_restore_and_uipi_fallback(self) -> None:
        clipboard = ["original-clipboard"]
        alt_polls = [True, True, False]
        alt_released = [False]
        ctrl_v_sent = [False]

        def fake_alt_down() -> bool:
            return alt_polls.pop(0) if alt_polls else False

        # 1. Normal window: waits for Alt release, releases Alt explicitly, pastes, and restores clipboard!
        res_ok = paste_text_into_foreground(
            "Hello dictated world",
            {"process_blacklist": ["1password.exe"], "title_patterns": ["Incognito"]},
            get_fg_fn=lambda: {"process": "notepad.exe", "title": "Untitled", "pid": 500},
            is_alt_down_fn=fake_alt_down,
            release_alt_fn=lambda: alt_released.__setitem__(0, True),
            send_ctrl_v_fn=lambda: (ctrl_v_sent.__setitem__(0, True) or True),
            clipboard_get_fn=lambda: clipboard[0],
            clipboard_set_fn=lambda v: clipboard.__setitem__(0, v),
            is_uipi_fn=lambda _pid: False,
            sleep_fn=lambda _s: None,
        )
        self.assertEqual(res_ok, {"ok": True})
        self.assertTrue(alt_released[0])
        self.assertTrue(ctrl_v_sent[0])
        self.assertEqual(clipboard[0], "original-clipboard", "Previous clipboard must be restored after Ctrl+V")

        # 2. UIPI elevated window: leaves dictated text in clipboard (`clipboard_only: True`)!
        res_uipi = paste_text_into_foreground(
            "Admin command note",
            {},
            get_fg_fn=lambda: {"process": "cmd.exe", "title": "Administrator: Command Prompt", "pid": 900},
            is_alt_down_fn=lambda: False,
            release_alt_fn=lambda: None,
            send_ctrl_v_fn=lambda: True,
            clipboard_get_fn=lambda: clipboard[0],
            clipboard_set_fn=lambda v: clipboard.__setitem__(0, v),
            is_uipi_fn=lambda _pid: True,
            sleep_fn=lambda _s: None,
        )
        self.assertEqual(res_uipi, {"ok": True, "clipboard_only": True})
        self.assertEqual(clipboard[0], "Admin command note", "Text must stay in clipboard on UIPI fallback")

        # 3. Blacklisted window: refuses paste with `privacy_blocked`!
        res_priv = paste_text_into_foreground(
            "Secret text",
            {"process_blacklist": ["keepassxc.exe"]},
            get_fg_fn=lambda: {"process": "keepassxc.exe", "title": "Passwords", "pid": 777},
            sleep_fn=lambda _s: None,
        )
        self.assertEqual(res_priv, {"ok": False, "error": "privacy_blocked"})

    def test_binary_framing_roundtrip(self) -> None:
        packed = encode_binary_frame({"kind": "frame_live", "w": 640, "h": 360}, b"\xff\xd8\xff\xd9")
        decoded = decode_binary_frame(packed)
        self.assertIsNotNone(decoded)
        assert decoded is not None
        self.assertEqual(decoded[0], {"kind": "frame_live", "w": 640, "h": 360})
        self.assertEqual(decoded[1], b"\xff\xd8\xff\xd9")


if __name__ == "__main__":
    unittest.main()
