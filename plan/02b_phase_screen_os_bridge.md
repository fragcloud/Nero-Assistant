# Session 2b Plan: Permission Gate, Native Process (PTT & Dictation Paste), Screen Capture, OS Bridge, Skills & MCP

> **Read first:** `00_master_overview.md`, `INTERFACES.md`, `PROGRESS.md`.
> **Scope:** the safety gate and audit log (built **first**), the Python native process (hotkeys including Dictate hold-to-paste, window sentinel, screen capture), OS tools, browser automation, local skills, **MCP (Model Context Protocol) client**, webhook.
> **Order matters:** do §1 before registering any non-readOnly tool.

---

## 1. Permission Gate & Audit (`server/gate.js`) — build first

1. **Pipeline** for every `execute()`: classify tier (`tool.tier(args, ctx)`) → apply taint escalation → apply Autonomy Mode matrix (origin `trigger|webhook`) → check `allow_rules` (R2 only) → if confirm needed, emit `confirm_request` and wait → run handler → write audit entry.
2. **Confirmation:** `confirm_request` carries `id`, single-use `nonce`, full args, tier, origin, `tainted`, `expiresAt` (60s). Resolve only from a UI `confirm_response` with matching `id`+`nonce`. Nothing the model emits (text, voice, tool args) can approve. **No UI client connected → deny.** Timeout → `timeout`. R3 cards need the UI's 1s-delay click (UI enforces; server also enforces a minimum 1s between request and approval).
3. **Command classifier** for `system_exec` (`classifyCommand(cmd)`): tokenise PowerShell/CMD (strip quotes/backticks/caret escapes), check R1 allowlist, R3 denylist (see `INTERFACES.md` §4), default R2. Unparseable or obfuscated input (base64 blobs, `-EncodedCommand`, nested `cmd /c`/`powershell -c`) → R3. Test with an adversarial corpus.
4. **Path guard** for `file_ops`: canonicalize with `fs.realpath` (resolves symlinks/junctions, `..`), block `~/.nero/.env`, `.ssh`, browser profile dirs, other users' dirs; anything outside the user home is R3.
5. **Untrusted wrapping & taint:** tools flagged `untrustedOutput` (including all MCP tools) return `<untrusted_content source="…">…</untrusted_content>` and set `ctx.tainted` for the rest of the turn. Taint resets on the next user-initiated turn.
6. **Emergency Stop** per `INTERFACES.md` §6, as `gate.emergencyStop()`; tracked child processes registered via `gate.track(proc)`; kill with `tree-kill`.
7. **Audit & Retry Trace:** every call (including denied/rejected) → `logger.appendAction`. Track if a tool call within 30s of a failed call on the same tool is a retry (`retry_of: prevCallId`) so S3's Trace Miner can learn from tool failures.
8. **Migration v2 & REST Routes:** Add `allow_rules` and `mcp_servers` tables. Expose `addAllowRule/listAllowRules/revokeAllowRule` and wire `GET/POST/DELETE /api/allow-rules` in `server/index.js` (creation only via UI session-authenticated request, never via tool).
9. Replace the 2a pass-through stub. Add dev-only `confirm` via `scripts/dev-client.js` for testing before the UI exists.

## 2. Native Process (`native/`, `server/native.js`)

1. **One Python process** `native/main.py` with modules `hotkeys.py`, `window.py`, `screen_cap.py`. It connects as a client to `/internal` using `NERO_INTERNAL_TOKEN`; protocol in `INTERFACES.md` §3. **No audio code.**
2. `server/native.js` supervises it: spawn with env tokens, restart with backoff on crash, tree-kill on server exit and on emergency stop, expose `getFullFrame()`, `setScreenShare(bool)`, `getActiveWindow()`, `pasteText(text)`, events `hotkey`, `window`.
3. **Hotkeys (`hotkeys.py`, `pynput`)** — read from config:
   * `ptt` (`F8`; emits `ptt_down`/`ptt_up`),
   * **`dictate` (`Alt+F8`; emits `dictate_down`/`dictate_up`, adopted from `isair/jarvis`)**,
   * `interrupt` (`Ctrl+F8`),
   * `emergency` (`Ctrl+Shift+F8`).
   Listen-only (no key suppression). Note: avoid bare `Esc`, it fires in every app.
4. **Hold-to-Paste Dictation Helper (`paste_text` in `window.py` / `main.py`):**
   * When Node sends `paste_text { id, text }` after `dictate_up` transcription finishes:
     1. Check foreground window against the privacy blacklist; if matched, skip and reply `paste_ack { id, ok: false, error: "privacy_blocked" }`.
     2. **Modifier Release Guard:** Poll `ctypes.windll.user32.GetAsyncKeyState(0x12)` (`VK_MENU` / `Alt`) for up to 300ms and send an explicit `Alt` key-up via `pynput` before synthesizing `Ctrl+V`, preventing Windows from interpreting `Alt` + `Ctrl+V` as `Ctrl+Alt+V` (*Paste Special*).
     3. Back up current text clipboard and write `text` using `pyperclip` (64-bit safe).
     4. Check if the foreground window process is elevated (UIPI check via `OpenProcessToken` / `TokenElevation` or catching `SendInput` block): if blocked by UIPI, leave `text` in the clipboard (do not restore previous clipboard) and reply `paste_ack { id, ok: true, clipboard_only: true }` so the UI can toast `"Copied to clipboard (elevated window) — press Ctrl+V"`.
     5. Otherwise synthesize `Ctrl+V`, wait 150ms, restore previous clipboard, and reply `paste_ack { id, ok: true }`.
5. **Window sentinel (`window.py`)** — Win32 via `ctypes` + `psutil`: foreground window title, process name, `GetLastInputInfo` idle seconds. Emit on change + 2s heartbeat. Always on (used by S3 observer), independent of screen share.

## 3. Screen Capture (`native/screen_cap.py`)

1. **Capture:** `mss` at `local_fps` (**5**, default) on the target monitor (`capture_scope`: `monitor` | `foreground_window`). Set DPI awareness at start.
2. **Memory:** keep **only the latest** raw frame (one buffer). No ring buffer of full-res frames. Compute diff on a **~160×90 grayscale thumbnail** (mean absolute difference / 255 vs `diff_threshold`).
3. **Adaptive Live stream:** on diff above threshold, downscale to `max_width`, JPEG at `jpeg_quality`, send `frame_live` — at most `live_max_fps` (**≤2**) frames/s. After motion stops, send one final **settle** frame after `settle_ms` so Live sees the end state. Static screen → 0 frames.
4. **On-demand full-res:** `get_full_frame { id }` → grab/encode the latest frame (if older than 1s, grab fresh), cap long edge at `full_max_width`, reply `full_frame` or `full_frame_error`. Encoded lazily; never pre-encoded.
5. **Privacy (best effort, fail closed):**
   * Check the foreground window **at grab time and again immediately before send / full-res encode** (avoid time-of-check gaps).
   * Match by **process name** (`process_blacklist`) **or** title regex (`title_patterns`, case-insensitive, user-editable).
   * On match: **purge the buffer**, stop sending, emit `screen_status { paused: "privacy" }`, and answer `get_full_frame` with `privacy_blocked`. Resume only after a clean grab.
   * Document the limit: a blacklisted window visible but not foreground on the captured monitor isn't detected; `foreground_window` scope avoids that.
6. **Visibility:** every enable/disable/pause emits `screen_share` events so the UI privacy badge is always truthful. `toggle_screen_share` tool: disable = R1, enable = R2.

## 4. OS Tools (`server/tools.js`, `server/browser.js`)

All registered with tier functions per `INTERFACES.md` §4 and routed through the gate.

* `system_exec({ command, shell })`: `powershell -NoProfile -NonInteractive` or `cmd`; default timeout 30s (configurable per call, max 5 min); stdout/stderr truncated to 20 KB; process tracked by the gate; cwd limited to user home unless R3-approved.
* `file_ops({ action, path, target, pattern })`: read/search/write/move/copy/delete. Delete → Recycle Bin by default (R2); permanent delete = R3. File contents returned as untrusted.
* `window_manager({ action, title })`, `clipboard_ops({ action, text })` (read returns untrusted + R2).
* `desktop_act` (UIA via pinned `agent-desktop`, background, `show_cursor:false`, `pagedown/pageup` scroll fallback) + `click_at({ x, y })` fallback for custom/Electron/game windows. Typing/clicking = R2.
* `browser.js`: CDP automation via pinned `agent-browser`; page text is **untrusted**; submit/payment/login actions = R3.
* Macro tools: `web_search` (untrusted), `media_control`, `system_telemetry`.
* `toggle_screen_share`, and wire `consult_brain`'s `include_screen` to the real `native.getFullFrame()`.

## 5. Skills (`server/skills.js`) & MCP Client (`server/mcp.js`)

1. **Local Skills (`server/skills.js`):**
   * Scan `~/.nero/skills/*/skill.json` (name, description, tool schema, requested capabilities, declared tier) on startup and on UI refresh; validate with a JSON schema.
   * **Disabled by default.** Enabling happens only from the UI (shows a warning: "runs with your full user permissions"). Enabled list in `config.skills.enabled`; store a **SHA-256 of the skill directory** at enable time and auto-disable if it changes.
   * **Execution** in a forked child process with a JSON message protocol, timeout, and gate tracking (crash isolation + killable; *not* a security sandbox — document this).
   * **Effective tier = max(declared, R2)**; skills requesting shell/fs-write capability are R3.
2. **Standard MCP Client (`server/mcp.js`, adopted from OpenJarvis & `isair/jarvis`):**
   * Supports standard **Model Context Protocol (MCP)** servers over `stdio` (spawned subprocess tracked by `gate.track(proc)`) and `sse` / `http` (localhost or user-configured URL).
   * Configured via `mcp_servers` table / `/api/mcp` (UI-only creation/enabling; **disabled by default**). Any secret env vars required by an MCP server are referenced by key name (`env_keys_json`, e.g., `["MCP_GITHUB_TOKEN"]`) and read from `~/.nero/.env` at spawn time—never stored in `config.json`.
   * On enable/connect, perform MCP `initialize` + `tools/list`, and register each tool as `mcp:<server>:<tool>` in `tools.js` with `untrustedOutput: true` and **minimum tier R2** (or **R3** if the tool name/description/annotations indicate delete/write/execute/send).
3. Hot-register both local skill tools and MCP tools into the registry and Live tool declarations without editing `tools.js`; emit `skills_changed`; wire `/api/skills` (`GET`, `POST /:name/toggle`) and `/api/mcp` (`GET`, `POST`, `PATCH /:id`, `DELETE /:id`) in `server/index.js` per `INTERFACES.md` §1.

## 6. Webhook (`server/index.js`)

`POST /api/agent-webhook` per `INTERFACES.md` §1. Payload becomes an `agent_event` (untrusted) that wakes Live with a short notification; it cannot directly invoke tools, and cannot approve anything.

## 7. Tests

* `gate`: tier table, taint escalation, autonomy matrix, nonce single-use, timeout, deny-without-UI, emergency stop clears pending and kills children.
* `classifyCommand`: adversarial corpus (encoded commands, `iex`, nested shells, `del /s`, quoting tricks) → R3; benign read-only → R1.
* `file_ops` path guard: symlink/junction/`..` escapes blocked.
* `native.js`: protocol parsing with a fake Python client (`hotkey`, `paste_text` / `paste_ack`); restart backoff.
* Python: diff function unit tests; privacy matcher unit tests; purge-on-match.
* `skills` & `mcp`: invalid schema rejected, default disabled, hash change disables local skill; mock MCP stdio server registers `mcp:mock:*` tools at minimum tier R2 with `untrustedOutput: true` and is killed on emergency stop.

## 8. Verification Checklist

* [ ] Every non-readOnly tool pauses for confirmation via `dev-client.js`; nothing runs with no UI client.
* [ ] `Remove-Item -Recurse …` and an obfuscated variant both classify R3.
* [ ] Holding `Alt+F8` (`dictate`), speaking, and releasing pastes the transcribed text into Notepad and restores the previous clipboard.
* [ ] Static screen → 0 frames to Live; moving content → ≤2 FPS; local capture runs at 5 FPS and CPU stays low.
* [ ] Switching to a blacklisted window purges the buffer; `include_screen` then returns `privacy_blocked`.
* [ ] Python never opens an audio device (`sounddevice` not installed).
* [ ] Dropping a skill folder lists it **disabled**; enabling it registers its tool; editing the folder disables it again.
* [ ] Connecting a sample MCP server lists its tools under `mcp:<server>:*` with R2 confirmation and untrusted output wrapping.
* [ ] Webhook without/with wrong token → 401; with token → untrusted event only.
* [ ] Emergency Stop (hotkey + dev-client) performs all 9 steps (including killing MCP stdio children).
* [ ] `actions.jsonl` has an entry for every call, including rejected ones and `retry_of` links. `node --check`, `node --test`, `pytest` (or `python -m unittest`) green. `PROGRESS.md` updated.
