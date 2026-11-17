"""
NERO 3.1 Native Helper Process (`native/main.py` — Session 2b §2, INTERFACES.md §3).

Connects to `ws://127.0.0.1:<NERO_PORT>/internal` authenticated with `NERO_INTERNAL_TOKEN`.
Responsibilities:
  1. Global hotkeys (`ptt`, `dictate` Alt+F8, `interrupt`, `emergency`).
  2. Foreground window sentinel (on change + 2s heartbeat).
  3. 5 FPS local screen capture + 160x90 diff + <=2 FPS Live stream + fail-closed privacy purge.
  4. Hold-to-Paste dictation helper (`paste_text` -> `paste_ack`).

Architectural lock D2: Python NEVER captures or plays audio.
"""

from __future__ import annotations

import asyncio
import json
import os
import struct
import sys
import time
from typing import Any

from websockets.asyncio.client import connect as ws_connect

from hotkeys import GlobalHotkeyListener
from screen_cap import ScreenCaptureEngine, enable_dpi_awareness
from window import WindowSentinel, paste_text_into_foreground

VERSION = "3.1.0"


def encode_binary_frame(header: dict[str, Any], payload: bytes) -> bytes:
    """Pack `[4-byte big-endian header length][UTF-8 JSON header][payload bytes]`."""
    header_bytes = json.dumps(header, separators=(",", ":")).encode("utf-8")
    return struct.pack(">I", len(header_bytes)) + header_bytes + payload


def decode_binary_frame(raw: bytes) -> tuple[dict[str, Any], bytes] | None:
    if len(raw) < 4:
        return None
    (header_len,) = struct.unpack(">I", raw[:4])
    if header_len <= 0 or 4 + header_len > len(raw):
        return None
    try:
        header = json.loads(raw[4 : 4 + header_len].decode("utf-8"))
    except Exception:
        return None
    if not isinstance(header, dict):
        return None
    return header, raw[4 + header_len :]


class NativeDaemon:
    def __init__(self, port: int, token: str) -> None:
        self.port = port
        self.token = token
        self.sentinel = WindowSentinel(heartbeat_sec=2.0)
        self.screen = ScreenCaptureEngine()
        self.shutdown_requested = False
        self._loop: asyncio.AbstractEventLoop | None = None
        self._outbound_queue: asyncio.Queue[str | bytes] | None = None
        self.hotkeys = GlobalHotkeyListener(on_hotkey=self._on_hotkey_from_thread)

    def _on_hotkey_from_thread(self, name: str) -> None:
        loop = self._loop
        queue = self._outbound_queue
        if loop is None or queue is None or loop.is_closed():
            return
        msg = json.dumps({"type": "hotkey", "name": name})
        loop.call_soon_threadsafe(self._enqueue_nowait, msg)

    def _enqueue_nowait(self, item: str | bytes) -> None:
        if self._outbound_queue is not None:
            try:
                self._outbound_queue.put_nowait(item)
            except asyncio.QueueFull:
                pass

    async def _send_json(self, ws: Any, payload: dict[str, Any]) -> None:
        await ws.send(json.dumps(payload, separators=(",", ":")))

    async def _send_binary(self, ws: Any, header: dict[str, Any], data: bytes) -> None:
        await ws.send(encode_binary_frame(header, data))

    async def _handle_node_message(self, ws: Any, raw: str | bytes) -> None:
        if isinstance(raw, bytes):
            return
        try:
            msg = json.loads(raw)
        except Exception:
            return
        if not isinstance(msg, dict):
            return

        msg_type = msg.get("type")
        if msg_type == "config":
            if isinstance(msg.get("screen_share"), dict):
                self.screen.apply_config(msg["screen_share"])
            if isinstance(msg.get("hotkeys"), dict):
                self.hotkeys.update_config(msg["hotkeys"])
            return

        if msg_type == "set_enabled":
            status_evt = self.screen.set_enabled(bool(msg.get("value")))
            await self._send_json(ws, status_evt)
            return

        if msg_type == "purge":
            self.screen.purge()
            return

        if msg_type == "get_full_frame":
            req_id = str(msg.get("id") or "")
            header_or_err, jpeg_bytes = self.screen.handle_get_full_frame(req_id, time.monotonic())
            if jpeg_bytes is None:
                await self._send_json(ws, header_or_err)
            else:
                await self._send_binary(ws, header_or_err, jpeg_bytes)
            return

        if msg_type == "paste_text":
            req_id = str(msg.get("id") or "")
            text = str(msg.get("text") or "")
            privacy_cfg = dict(self.screen.privacy_cfg)
            result = await asyncio.to_thread(paste_text_into_foreground, text, privacy_cfg)
            ack: dict[str, Any] = {"type": "paste_ack", "id": req_id, "ok": bool(result.get("ok"))}
            if result.get("clipboard_only"):
                ack["clipboard_only"] = True
            if result.get("error"):
                ack["error"] = str(result["error"])
            await self._send_json(ws, ack)
            return

        if msg_type == "shutdown":
            self.shutdown_requested = True
            await ws.close()
            return

    async def _outbound_pump(self, ws: Any) -> None:
        assert self._outbound_queue is not None
        while not self.shutdown_requested:
            item = await self._outbound_queue.get()
            await ws.send(item)

    async def _window_loop(self, ws: Any) -> None:
        while not self.shutdown_requested:
            evt = self.sentinel.poll(time.monotonic())
            if evt is not None:
                await self._send_json(ws, evt)
            await asyncio.sleep(0.25)

    async def _screen_loop(self, ws: Any) -> None:
        while not self.shutdown_requested:
            started = time.monotonic()
            json_events, bin_frames = self.screen.step(started)
            for evt in json_events:
                await self._send_json(ws, evt)
            for header, jpeg in bin_frames:
                await self._send_binary(ws, header, jpeg)

            interval = 1.0 / max(1.0, min(15.0, self.screen.local_fps))
            elapsed = time.monotonic() - started
            await asyncio.sleep(max(0.01, interval - elapsed))

    async def _reader_loop(self, ws: Any) -> None:
        async for raw in ws:
            await self._handle_node_message(ws, raw)
            if self.shutdown_requested:
                break

    async def run_session(self) -> None:
        uri = f"ws://127.0.0.1:{self.port}/internal"
        headers = {"X-Nero-Internal-Token": self.token}
        async with ws_connect(uri, additional_headers=headers, max_size=16 * 1024 * 1024) as ws:
            self._outbound_queue = asyncio.Queue(maxsize=256)
            await self._send_json(ws, {"type": "hello", "role": "native", "version": VERSION})

            tasks = [
                asyncio.create_task(self._reader_loop(ws)),
                asyncio.create_task(self._outbound_pump(ws)),
                asyncio.create_task(self._window_loop(ws)),
                asyncio.create_task(self._screen_loop(ws)),
            ]
            done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)
            for task in done:
                exc = task.exception()
                if exc is not None and not self.shutdown_requested:
                    raise exc

    async def run_forever(self) -> None:
        self._loop = asyncio.get_running_loop()
        enable_dpi_awareness()
        self.hotkeys.start()
        backoff = 1.0
        try:
            while not self.shutdown_requested:
                connected_at = time.monotonic()
                try:
                    await self.run_session()
                    if self.shutdown_requested:
                        break
                except Exception as exc:
                    print(f"[native] connection error: {exc}", file=sys.stderr, flush=True)
                if time.monotonic() - connected_at > 5.0:
                    backoff = 1.0
                if not self.shutdown_requested:
                    await asyncio.sleep(backoff)
                    backoff = min(15.0, backoff * 2.0)
        finally:
            self.hotkeys.stop()
            self.screen.close()


def main() -> int:
    port_raw = os.environ.get("NERO_PORT", "").strip()
    token = os.environ.get("NERO_INTERNAL_TOKEN", "").strip()
    if not port_raw or not token:
        print("[native] NERO_PORT and NERO_INTERNAL_TOKEN are required", file=sys.stderr)
        return 2
    try:
        port = int(port_raw)
    except ValueError:
        print(f"[native] invalid NERO_PORT: {port_raw}", file=sys.stderr)
        return 2

    daemon = NativeDaemon(port=port, token=token)
    try:
        asyncio.run(daemon.run_forever())
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
