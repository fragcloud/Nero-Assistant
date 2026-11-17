# Session 4 Plan: Tauri Floating UI, Audio Pipeline, Memory Viewer, Telemetry Dashboard & Settings

> **Read first:** `00_master_overview.md`, `INTERFACES.md`, `PROGRESS.md`.
> **Scope:** `public/` UI, `src-tauri/` shell, browser audio pipeline, **Silent Mode & Dictation indicators**, **interactive Memory & Habit Viewer**, **Quota/Telemetry dashboard**, MCP settings, onboarding, confirmation cards. All backend contracts already exist (S1–S3); this session wires them to a real UI.

---

## 1. Tauri Shell (`src-tauri/`)

1. **Window:** Tauri v2, `transparent`, `decorations:false`, `alwaysOnTop`, `skipTaskbar`, tray-resident. Loads `http://127.0.0.1:<port>` (port from `config.server.port` / `runtime.json`).
2. **Remote-URL capabilities:** because the page is a remote origin, define a **minimal capability allowlist** scoped to `http://127.0.0.1:*` with only what's needed (`start-dragging`, `set-size`, `set-position`, show/hide). No fs/shell/http plugins exposed to the page.
3. **Tray commands without page IPC:** tray items (Show/Hide, Mute Mic, **Silent Companion Mode**, Open Settings, Run on Startup, Emergency Stop, Quit) send commands to the server through `/internal` (token read from `~/.nero/runtime.json`); the server broadcasts the resulting events to the UI.
4. **Lifecycle:** single-instance plugin; autostart plugin for "Run on Startup"; launcher starts the Node server if it isn't running; on **Quit** ask the server to shut down gracefully, which tree-kills the Python process, browser, MCP servers, and skill children.
5. **Fallback:** if `bin/nero-ui.exe` is absent, `start-nero.cmd` opens the default browser (same UI).
6. Build via `tauri build` (CI in S5). Expect unsigned binary; SmartScreen behavior documented in S5.

## 2. Light Theme Bubble & States (`public/style.css`, `index.html`)

1. **Collapsed bubble & DPI-Safe Resize Choreography:**
   * Light theme (`#FFFFFF` / frosted `rgba(255,255,255,0.92)`, text `#1E293B`), draggable via drag region, smooth expand/collapse.
   * Always use Tauri `LogicalSize` and `LogicalPosition` (never raw physical pixels) so 125% / 150% Windows display scaling renders accurately.
   * **Anti-flicker choreography:** When expanding (`bubble` → `drawer`), `await appWindow.setSize(new LogicalSize(w, h))` **before** starting the CSS opacity/scale expand transition. When collapsing (`drawer` → `bubble`), play the CSS collapse transition first and call `appWindow.setSize(collapsedLogicalSize)` inside the `transitionend` callback so WebView2 never clips the drop shadow mid-animation.
2. **State visuals** (driven by `state`, `ptt`, `silent_mode`, mic level):
   * Idle/Muted: slate `#94A3B8` static
   * Listening: sky `#0EA5E9` ring scaled to RMS
   * **Dictating (`Alt+F8` hold-to-paste):** emerald `#10B981` crisp double-ring pulse
   * Thinking: violet `#8B5CF6` breathing
   * Talking: blue `#2563EB` audio-reactive
   * Reconnecting/Offline: red `#EF4444`
   * Hibernating: dimmed slate with slow fade
3. **Badges:**
   * **Privacy badge:** red/amber dot while screen share is streaming; grey "paused" variant when `paused:"privacy"`. Must always reflect the server's `screen_share` event.
   * **Silent Mode badge:** subtle muted-bell badge when `silent_mode: true` so the user knows voice output is silenced.
4. Accessibility: honor `prefers-reduced-motion` (replace pulses with static color/ring), sufficient contrast, keyboard-focusable controls.

## 3. Popup Drawer

1. **Header:** assistant name, mode badge (Focus/Casual, with manual override), **Silent Companion Mode 1-click toggle** (mutes room listening + TTS while keeping text chat & dictation live), Autonomy Mode toggle (Passive/Assisted/Autonomous), always-visible **Emergency Stop** (sends `emergency_stop`, behavior in `INTERFACES.md` §6).
2. **Quick bar:** mic mute/live toggle, listen-mode switch (PTT / Open-mic / Hold-to-Dictate button), screen-share toggle, text input (Enter to send), Memory Viewer shortcut icon, settings gear.
3. **Feed:**
   * Markdown chat with streaming (`stream_chunk`; sanitize rendered HTML — no raw HTML/script from model output) + **Timeline Rewind button** on user messages (`rewind_timeline` to delete/regenerate from that turn, adopted from `isair/jarvis`).
   * Collapsible tool pills (`tool_start`/`tool_end`, tier badge, origin).
   * `suggestion` cards (routine offers, miner habit/persona/routing proposals with accept/reject and clear diff view).
4. **Confirmation cards** (`confirm_request`): show tool, **full args**, tier, origin, tainted warning, countdown to `expiresAt`, plus optional **"Always allow this R2 action"** checkbox (only when `tier === 2` and `!tainted`). Buttons send `confirm_response` with `id`+`nonce`. **R3:** button disabled for 1s, no Enter-key shortcut, red styling. Card closes on `confirm_resolved`. Keyboard shortcut approval is **not** offered for any tier.

## 4. Audio Pipeline (`public/app.js`, `public/worklets/pcm-capture.worklet.js`)

Browser-only capture (decision D2). Python is not involved.

1. **Devices:** `enumerateDevices()`; `getUserMedia({ audio: { deviceId, echoCancellation: true, noiseSuppression: true, autoGainControl: false } })` — **AGC off** so RMS thresholds are meaningful. Output via `AudioContext.setSinkId()` with graceful fallback. Persist `input_device_id`/`output_device_id`.
2. **Worklet:** resample to 16 kHz PCM16, compute RMS, and apply the **noise gate** with:
   * threshold = `mic_sensitivity` (slider 0.001–0.15, log-scaled),
   * **hysteresis** (open threshold slightly above close threshold),
   * **hangover** `audio.hangover_ms` (250ms) so word endings aren't clipped,
   * **pre-roll** `audio.preroll_ms` (300ms) emitted when the gate opens so first syllables aren't lost.
3. **Listen & Dictation modes:**
   * `ptt` — gate forced open with `target: "live"` only while the server broadcasts `ptt {down:true, mode:"ptt"}` (or the on-screen PTT button is held);
   * **`dictate`** — whenever `ptt {down:true, mode:"dictate"}` (`Alt+F8`) is held, gate opens with header `target: "dictate"` (works even when `silent_mode` is on);
   * `open_mic` — gate follows RMS threshold (disabled while `silent_mode` is on).
   * Muted → no frames at all.
4. **Playback & barge-in:** queue `audio_out` (ignored if `silent_mode` is true); on `interrupt`/`state` change away from talking, flush the queue immediately.
5. **Meter:** live RMS meter in Settings with a draggable threshold marker (reads the same RMS the gate uses). Sensitivity changes apply live without restarting capture.

## 5. Settings Modal, Memory Viewer & Telemetry Dashboard (session-token-protected API)

* **Identity & Voice:** assistant name, owner nickname, voice, language, default Autonomy Mode, Silent Mode toggle.
* **API Keys 1–5 & Quota/Telemetry Dashboard (adopted from OpenJarvis):**
  * Write-only fields (masked display), per-key "Validate", hot-reload on save. Note that keys from one GCP project share quota.
  * **Per-Key Quota & Latency Table (`/api/telemetry`):** shows each key slot (`1..5`) + Custom LLM with status badge (`Healthy` / `Cooldown` / `Disabled`), today's requests, input/output tokens, average latency (ms), and 429 count.
* **Brain & Complexity Router:** provider (`gemini` / `custom`), routing mode (`manual` vs **`auto` query-complexity routing**), custom `base_url` + `model` (config) and key (`.env`), **Test Vision Connection** (S2a), one-time consent for sending screen frames to a third-party endpoint.
* **Audio, Dictation & Screen:** devices, sensitivity + meter, listen mode, hotkeys (`ptt`, `dictate`, `interrupt`, `emergency`), dictation filler-stripping toggle, FPS settings (local 5 default), privacy blacklist editor (process names + title patterns) with the best-effort disclaimer.
* **Interactive Memory & Habit Viewer (adopted from `isair/jarvis`):**
  * Dedicated tab to browse, search, filter by category (`preference`, `rule`, `alias`, `habit`, `workflow`, `general`) or status (`active`, `proposed`, `archived`), pin/unpin, inline-edit, or delete memories, plus review/accept/reject pending Miner proposals (habits, persona diffs, and trace routing hints).
* **Privacy & Data:** observer on/off, store-titles toggle, PII/secret context redaction toggle (`redact_sensitive_context`), retention days, **Delete all data** (memories, timeline, activity, telemetry, persona history) with confirm, export backup.
* **Persona:** active persona, history, revert.
* **Skills & MCP Servers:**
  * Local skills list with description, requested capabilities, effective tier, hash status; enable/disable with the full-permissions warning.
  * **MCP Servers Manager (`/api/mcp`):** add/edit/enable/disable standard `stdio` or `sse` MCP servers, view discovered `mcp:<server>:<tool>` tools and their assigned R2/R3 risk tier.
* **Automations:** triggers list, allow rules list with revoke.

## 6. Onboarding (shown automatically when 0 keys)

1. Assistant name + nickname. 2. At least one Gemini key with instant validation (up to 5 optional). 3. Mic/speaker selection + sensitivity test with the meter. 4. **Consent step:** explain screen share, observer, PII redaction, and third-party brain; defaults are conservative (screen share off, titles not stored, redaction on).

## 7. Tests / Verification

* UI logic tests (node:test) for the gate state machine in the worklet (hysteresis, hangover, pre-roll) using synthetic PCM.
* [ ] Bubble draggable, always-on-top, tray works; Quit leaves no stray `python`/`node`/browser/MCP processes.
* [ ] Pulse color/animation clearly distinguishes Idle, Listening, Dictating, Thinking, Talking, Hibernating, Offline; Silent Mode badge appears when enabled; reduced-motion respected.
* [ ] PTT: audio only flows while F8 is held, and the first word isn't clipped; Dictate (`Alt+F8`): transcribes and pastes into active window; open-mic: fan noise below threshold sends nothing.
* [ ] Memory Viewer searches, pins, edits, deletes memories, and accepts/rejects Miner proposals; Quota/Telemetry dashboard displays live token & latency stats per key slot.
* [ ] Changing keys/custom LLM/MCP servers in Settings applies immediately with no server restart; keys never appear in full in DevTools/network responses.
* [ ] Approve/Reject on a confirmation card unblocks/cancels the exact `gate.js` action; expired cards auto-reject; R3 button has the delay.
* [ ] Emergency Stop button and tray item perform all 9 steps.
* [ ] Model-generated Markdown cannot inject script/HTML. `PROGRESS.md` updated.
