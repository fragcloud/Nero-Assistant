"""
Screen capture engine (Session 2b §3, INTERFACES.md §3, §7).

- Local capture at `local_fps` (default 5 FPS) via `mss`.
- Single latest raw frame kept in RAM (zero ring buffer).
- Motion detection on a 160x90 grayscale thumbnail (`mean(|curr - prev|) / 255.0`).
- Live JPEG stream capped at `live_max_fps` (<= 2 FPS), 0 FPS when static, plus one
  `settle_ms` settle frame after motion stops.
- Lazy on-demand `get_full_frame` (re-grabs if > 1s stale, caps long edge at `full_max_width`).
- Fail-closed TOCTOU privacy filter: checks foreground window BEFORE grab AND AGAIN
  immediately before sending `frame_live` or encoding `full_frame`; purges buffer on match.

Privacy limitation note:
  Blacklist matching inspects the Win32 foreground window. On a multi-window monitor,
  a blacklisted window visible in the background while another app is foreground will
  not be detected in `monitor` scope; set `capture_scope` to `"foreground_window"`
  (`"window"`) to restrict pixel capture to the active foreground window bounds.

Architectural lock D2: Python NEVER imports or touches audio devices.
"""

from __future__ import annotations

import ctypes
import io
from typing import Any, Callable

import mss
import numpy as np
from PIL import Image

from window import get_foreground_window, match_privacy_blacklist

THUMB_WIDTH = 160
THUMB_HEIGHT = 90


def enable_dpi_awareness() -> bool:
    """Enable Per-Monitor DPI awareness so mss captures physical resolution on scaled displays."""
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
        return True
    except Exception:
        try:
            ctypes.windll.user32.SetProcessDPIAware()
            return True
        except Exception:
            return False


def compute_gray_thumbnail(
    rgb_bytes: bytes,
    width: int,
    height: int,
    thumb_size: tuple[int, int] = (THUMB_WIDTH, THUMB_HEIGHT),
) -> np.ndarray:
    """Downscale raw RGB24 bytes to a 160x90 grayscale uint8 numpy array."""
    img = Image.frombytes("RGB", (int(width), int(height)), rgb_bytes)
    gray = img.resize(thumb_size, Image.Resampling.BILINEAR).convert("L")
    return np.asarray(gray, dtype=np.uint8)


def compute_frame_diff(thumb_a: np.ndarray | None, thumb_b: np.ndarray | None) -> float:
    """Mean absolute pixel difference normalized to [0.0, 1.0]."""
    if thumb_a is None or thumb_b is None:
        return 1.0
    if thumb_a.shape != thumb_b.shape:
        return 1.0
    diff = np.abs(thumb_a.astype(np.float32) - thumb_b.astype(np.float32))
    return float(np.mean(diff) / 255.0)


def encode_jpeg(
    rgb_bytes: bytes,
    width: int,
    height: int,
    max_dim: int,
    quality: int = 75,
    *,
    cap_long_edge: bool = False,
) -> tuple[bytes, int, int]:
    """Downscale proportionally if needed and JPEG-encode into memory."""
    img = Image.frombytes("RGB", (int(width), int(height)), rgb_bytes)
    out_w, out_h = img.size
    limit = max(64, int(max_dim))

    if cap_long_edge:
        long_edge = max(out_w, out_h)
        if long_edge > limit:
            scale = limit / float(long_edge)
            out_w = max(1, int(round(out_w * scale)))
            out_h = max(1, int(round(out_h * scale)))
            img = img.resize((out_w, out_h), Image.Resampling.BILINEAR)
    else:
        if out_w > limit:
            scale = limit / float(out_w)
            out_w = limit
            out_h = max(1, int(round(out_h * scale)))
            img = img.resize((out_w, out_h), Image.Resampling.BILINEAR)

    buf = io.BytesIO()
    clamped_q = min(100, max(10, int(quality)))
    img.save(buf, format="JPEG", quality=clamped_q)
    return buf.getvalue(), out_w, out_h


class MssGrabber:
    """Thin stateful wrapper over mss supporting `monitor` and `foreground_window` scopes."""

    def __init__(self) -> None:
        self._sct: Any = None

    def grab(self, scope: str, fg_window: dict[str, Any] | None) -> tuple[bytes, int, int] | None:
        try:
            if self._sct is None:
                self._sct = mss.mss()
            target_region = None
            if scope in ("window", "foreground_window"):
                bounds = fg_window.get("bounds") if fg_window else None
                if not bounds or bounds.get("width", 0) <= 0 or bounds.get("height", 0) <= 0:
                    return None
                target_region = {
                    "left": int(bounds["left"]),
                    "top": int(bounds["top"]),
                    "width": int(bounds["width"]),
                    "height": int(bounds["height"]),
                }
            else:
                monitors = self._sct.monitors
                target_region = monitors[1] if len(monitors) > 1 else monitors[0]

            shot = self._sct.grab(target_region)
            return shot.rgb, int(shot.width), int(shot.height)
        except Exception:
            self.close()
            return None

    def close(self) -> None:
        if self._sct is not None:
            try:
                self._sct.close()
            except Exception:
                pass
            self._sct = None


class ScreenCaptureEngine:
    """
    Deterministic single-buffer capture & diff state machine.
    `step(now)` runs at `local_fps` (5 Hz default); `handle_get_full_frame` serves lazy full-res JPEGs.
    """

    def __init__(
        self,
        *,
        grab_fn: Callable[[str, dict[str, Any] | None], tuple[bytes, int, int] | None] | None = None,
        get_fg_fn: Callable[[], dict[str, Any] | None] = get_foreground_window,
    ) -> None:
        self._grabber = MssGrabber() if grab_fn is None else None
        self._grab = grab_fn if grab_fn is not None else self._grabber.grab
        self._get_fg = get_fg_fn

        # Configurable parameters (synced from Node `config.screen_share`)
        self.enabled: bool = False
        self.capture_scope: str = "monitor"
        self.local_fps: float = 5.0
        self.live_max_fps: float = 2.0
        self.max_width: int = 1280
        self.full_max_width: int = 2560
        self.jpeg_quality: int = 75
        self.diff_threshold: float = 0.015
        self.settle_ms: int = 300
        self.privacy_cfg: dict[str, Any] = {
            "process_blacklist": ["1password.exe", "bitwarden.exe", "keepass.exe", "keepassxc.exe"],
            "title_patterns": ["InPrivate", "Incognito", "Private Browsing", "Private Window", "Penyamaran"],
        }

        # Single latest frame in memory (NEVER a history/ring buffer)
        self._latest_frame: dict[str, Any] | None = None
        self._prev_grab_thumb: np.ndarray | None = None
        self._last_sent_thumb: np.ndarray | None = None
        self._last_live_send_ts: float = -1e9
        self._last_motion_ts: float = -1e9
        self._needs_settle: bool = False
        self._paused: str | None = None

    @property
    def latest_frame(self) -> dict[str, Any] | None:
        return self._latest_frame

    @property
    def paused(self) -> str | None:
        return self._paused

    def apply_config(self, screen_cfg: dict[str, Any] | None) -> None:
        if not isinstance(screen_cfg, dict):
            return
        if "capture_scope" in screen_cfg:
            self.capture_scope = str(screen_cfg["capture_scope"] or "monitor")
        if "local_fps" in screen_cfg:
            self.local_fps = min(15.0, max(1.0, float(screen_cfg["local_fps"])))
        if "live_max_fps" in screen_cfg:
            self.live_max_fps = min(2.0, max(0.2, float(screen_cfg["live_max_fps"])))
        if "max_width" in screen_cfg:
            self.max_width = max(320, int(screen_cfg["max_width"]))
        if "full_max_width" in screen_cfg:
            self.full_max_width = max(320, int(screen_cfg["full_max_width"]))
        if "jpeg_quality" in screen_cfg:
            self.jpeg_quality = min(100, max(10, int(screen_cfg["jpeg_quality"])))
        if "diff_threshold" in screen_cfg:
            self.diff_threshold = min(1.0, max(0.0, float(screen_cfg["diff_threshold"])))
        if "settle_ms" in screen_cfg:
            self.settle_ms = max(0, int(screen_cfg["settle_ms"]))
        if isinstance(screen_cfg.get("privacy"), dict):
            self.privacy_cfg = {
                "process_blacklist": list(screen_cfg["privacy"].get("process_blacklist") or []),
                "title_patterns": list(screen_cfg["privacy"].get("title_patterns") or []),
            }
        if "enabled" in screen_cfg:
            self.set_enabled(bool(screen_cfg["enabled"]))

    def set_enabled(self, value: bool) -> dict[str, Any]:
        next_val = bool(value)
        self.enabled = next_val
        if not next_val:
            self.purge()
            self._paused = None
        return {"type": "screen_status", "enabled": self.enabled}

    def purge(self) -> None:
        """Immediately wipe the single frame buffer and diff thumbnails from RAM."""
        self._latest_frame = None
        self._prev_grab_thumb = None
        self._last_sent_thumb = None
        self._needs_settle = False

    def close(self) -> None:
        self.purge()
        if self._grabber is not None:
            self._grabber.close()

    def _pause_for_privacy(self, reason: str) -> list[dict[str, Any]]:
        self.purge()
        events: list[dict[str, Any]] = []
        if self._paused != "privacy":
            self._paused = "privacy"
            events.append(
                {
                    "type": "screen_status",
                    "enabled": self.enabled,
                    "paused": "privacy",
                    "reason": reason,
                }
            )
        return events

    def step(self, now: float) -> tuple[list[dict[str, Any]], list[tuple[dict[str, Any], bytes]]]:
        """
        Execute one 5 FPS capture tick.
        Returns `(json_messages, binary_frames)` where each binary frame is `(header_dict, jpeg_bytes)`.
        """
        if not self.enabled:
            if self._latest_frame is not None:
                self.purge()
            return [], []

        # 1. Pre-grab fail-closed privacy check.
        fg_before = self._get_fg()
        blocked_before = match_privacy_blacklist(fg_before, self.privacy_cfg)
        if blocked_before is not None:
            return self._pause_for_privacy(blocked_before), []

        # 2. Grab raw frame.
        grabbed = self._grab(self.capture_scope, fg_before)
        if grabbed is None:
            self.purge()
            events: list[dict[str, Any]] = []
            if self._paused != "error":
                self._paused = "error"
                events.append({"type": "screen_status", "enabled": True, "paused": "error", "reason": "capture_failed"})
            return events, []

        # 3. Post-grab privacy re-check before storing into `_latest_frame` (closes TOCTOU gap).
        fg_after = self._get_fg()
        blocked_after = match_privacy_blacklist(fg_after, self.privacy_cfg)
        if blocked_after is not None:
            return self._pause_for_privacy(blocked_after), []

        json_events: list[dict[str, Any]] = []
        if self._paused is not None:
            self._paused = None
            json_events.append({"type": "screen_status", "enabled": True})

        rgb, w, h = grabbed
        # Keep ONLY this single latest raw frame in RAM.
        self._latest_frame = {"rgb": rgb, "w": w, "h": h, "ts": now}

        thumb = compute_gray_thumbnail(rgb, w, h)
        is_first = self._prev_grab_thumb is None
        diff = 1.0 if is_first else compute_frame_diff(thumb, self._prev_grab_thumb)
        self._prev_grab_thumb = thumb

        min_live_interval = 1.0 / max(0.2, min(2.0, self.live_max_fps))
        settle_sec = max(0.0, self.settle_ms / 1000.0)
        should_send = False

        if diff >= self.diff_threshold:
            self._last_motion_ts = now
            if (now - self._last_live_send_ts) >= min_live_interval:
                should_send = True
                self._needs_settle = False
            else:
                self._needs_settle = True
        elif self._needs_settle and (now - self._last_motion_ts) >= settle_sec:
            if (now - self._last_live_send_ts) >= min_live_interval:
                if self._last_sent_thumb is None or compute_frame_diff(thumb, self._last_sent_thumb) > 0.0:
                    should_send = True
                self._needs_settle = False

        if not should_send:
            return json_events, []

        # 4. Final privacy check immediately prior to JPEG encode + WS send.
        fg_send = self._get_fg()
        blocked_send = match_privacy_blacklist(fg_send, self.privacy_cfg)
        if blocked_send is not None:
            return json_events + self._pause_for_privacy(blocked_send), []

        jpeg_bytes, out_w, out_h = encode_jpeg(
            rgb,
            w,
            h,
            self.max_width,
            self.jpeg_quality,
            cap_long_edge=False,
        )
        self._last_live_send_ts = now
        self._last_sent_thumb = thumb
        header = {"kind": "frame_live", "w": out_w, "h": out_h, "ts": int(now * 1000)}
        return json_events, [(header, jpeg_bytes)]

    def handle_get_full_frame(self, req_id: str, now: float) -> tuple[dict[str, Any], bytes | None]:
        """
        Serve `get_full_frame { id }`:
        - Returns `({"type": "full_frame_error", "id": req_id, "code": ...}, None)` on error/privacy/disabled.
        - Otherwise returns `(binary_header_dict, jpeg_bytes)`.
        """
        fg_initial = self._get_fg()
        if match_privacy_blacklist(fg_initial, self.privacy_cfg) is not None:
            self.purge()
            self._paused = "privacy"
            return {"type": "full_frame_error", "id": req_id, "code": "privacy_blocked"}, None

        if not self.enabled:
            return {"type": "full_frame_error", "id": req_id, "code": "disabled"}, None

        frame = self._latest_frame
        if frame is None or (now - float(frame["ts"])) > 1.0:
            grabbed = self._grab(self.capture_scope, fg_initial)
            if grabbed is None:
                return {"type": "full_frame_error", "id": req_id, "code": "no_frame"}, None
            rgb, w, h = grabbed
            frame = {"rgb": rgb, "w": w, "h": h, "ts": now}
            self._latest_frame = frame

        # Immediate pre-encode TOCTOU privacy check.
        if match_privacy_blacklist(self._get_fg(), self.privacy_cfg) is not None:
            self.purge()
            self._paused = "privacy"
            return {"type": "full_frame_error", "id": req_id, "code": "privacy_blocked"}, None

        jpeg_bytes, out_w, out_h = encode_jpeg(
            frame["rgb"],
            frame["w"],
            frame["h"],
            self.full_max_width,
            self.jpeg_quality,
            cap_long_edge=True,
        )
        header = {
            "kind": "full_frame",
            "id": req_id,
            "w": out_w,
            "h": out_h,
            "ts": int(float(frame["ts"]) * 1000),
        }
        return header, jpeg_bytes
