# NERO 3.1

A personal AI desktop assistant for Windows. NERO listens when you hold a key, controls the PC through a risk-tiered permission gate, learns your routines from local activity, and keeps every piece of personal data in `%USERPROFILE%\.nero\`.

> **Status:** v3.1.0, early release. Windows 10/11 x64 only. The floating shell is shipped unsigned — verify the SHA-256 before you run it.

## What it does

- **Voice, dictation and silent mode** — push-to-talk (`F8`), hold-to-paste dictation (`Alt+F8`), open-mic mode, and a Silent Companion Mode that keeps text chat, tools and dictation while muting room listening and spoken replies.
- **Deep Brain** — `consult_brain` asks Gemini or any OpenAI-compatible vision endpoint, streams Markdown to the UI, and logs tokens/latency per key. Optional `auto` routing sends cheap queries to the fast model and escalates hard ones.
- **Screen awareness** — local 5 FPS capture with a tiny diff thumbnail, at most 2 FPS to the model, and a privacy blacklist that purges the frame buffer. Capture is off by default.
- **Memory and habits** — SQLite-backed memories with BM25 search, a local observer, and a miner that proposes habits, persona changes and routing hints. Proposals never apply without your approval.
- **Autonomy with brakes** — schedule, file, system, webhook and routine triggers run through the same risk gate. R1 runs, R2 asks, R3 always asks, and Emergency Stop stops everything.
- **Skills and MCP** — drop-in local skills and standard Model Context Protocol servers, disabled until enabled, hash-pinned, and never below risk tier R2.

## Screenshots

The floating drawer (expanded) and the settings panel with the API key slots and quota window:

| Drawer | Settings → Keys & Quota |
| :-- | :-- |
| ![NERO drawer](docs/ui-main.jpg) | ![Keys and quota](docs/ui-settings-keys.jpg) |

Both are captured from the browser fallback at the floating window's real size; the Tauri shell renders the same page in a frameless, always-on-top window.

## Requirements

| Component | Requirement |
| :-- | :-- |
| OS | Windows 10/11 x64 (no macOS/Linux support) |
| Node.js | 22 or 24 LTS (better-sqlite3 13 needs Node ≥ 22) |
| Python | 3.11+ with `py` or `python` on `PATH` (3.13/3.14 tested) |
| API access | A Gemini API key (`GEMINI_API_KEY_1`) and optionally an OpenAI-compatible endpoint |
| Rust | Only needed to build the floating shell from source |

## Install

```bat
git clone https://github.com/fragcloud/Nero-Assistant.git
cd Nero-Assistant
launcher\install-nero.cmd
```

The installer is idempotent. It checks your Node version, seeds `%USERPROFILE%\.nero\` with `config.json` and `.env`, generates `NERO_WEBHOOK_TOKEN`, installs the pinned npm and Python dependencies, and downloads the pinned `nero-ui.exe` together with `SHA256SUMS`.

**The downloaded binary is only installed when its SHA-256 matches the published checksum.** On a mismatch, a missing asset, or no network, the installer stops and leaves the browser UI as the fallback. It never runs an unverified binary.

Manual equivalent:

```bat
node scripts/setup.js
```

## First run

```bat
launcher\start-nero.cmd
```

The launcher starts the server on `127.0.0.1`, waits for `/api/health`, then opens `bin\nero-ui.exe` or your default browser. With zero API keys NERO boots in **onboarding mode** and the settings wizard walks you through the first key.

Open Settings and paste keys into slots 1–5. Keys are stored only in `%USERPROFILE%\.nero\.env`; the API and UI return masked values such as `****abcd`.

### Default hotkeys

| Hotkey | Action |
| :-- | :-- |
| `F8` (hold) | Push-to-talk |
| `Alt+F8` (hold) | Dictation — transcribe and paste into the focused app |
| `Ctrl+F8` | Interrupt the current answer |
| `Ctrl+Shift+F8` | Emergency Stop |

Hotkeys are configurable in `config.json` under `hotkeys`. Bare `Esc` is intentionally not bindable.

## Silent Companion Mode and dictation

- Toggle **Silent** in the header (or tray). Room listening pauses and spoken replies are suppressed; text chat, tool calls and dictation keep working.
- Hold `Alt+F8`, speak, release. NERO waits for the `Alt` key to be up, backs up the clipboard, pastes the transcription into the focused window, then restores your previous clipboard.
- If the target window runs elevated (UIPI), NERO leaves the text in the clipboard and reports `clipboard_only` so you can press `Ctrl+V` yourself.
- Dictation is context-isolated: it never enters the Live conversation, and the text is not written to the timeline.

## Configuration

Configuration lives in `%USERPROFILE%\.nero\config.json` (versioned and deep-merged). Secrets live only in `%USERPROFILE%\.nero\.env`. [`nero.config.example.json`](nero.config.example.json) holds the shipped defaults; the settings UI exposes the same fields.

Common settings:

| Area | Keys |
| :-- | :-- |
| Server | `server.port` (default 4817, loopback only) |
| Voice | `live.model`, `live.voice`, `live.listen_mode`, `live.silent_mode`, `live.idle_hibernate_ms` |
| Brain | `brain.provider` (`gemini`/`custom`), `brain.routing` (`manual`/`auto`), `brain.gemini_model`, `brain.custom.*` |
| Screen | `screen_share.enabled`, `capture_scope`, `local_fps`, `live_max_fps`, `privacy.process_blacklist`, `privacy.title_patterns` |
| Privacy | `privacy.observer_enabled`, `store_window_titles` (default `false`), `redact_sensitive_context`, retention days |
| Autonomy | `autonomy.mode` (`passive`/`assisted`/`autonomous`), `miner.auto_apply` (default `false`) |

Do not put secrets in `config.json`; the loader rejects them.

## Model Context Protocol (MCP)

1. Settings → **Skills & MCP** → *Add MCP server*.
2. Choose `stdio` (command + args) or `http`/`sse` (URL).
3. Reference secrets by env key name (`MCP_<NAME>_TOKEN`) and add the value to `%USERPROFILE%\.nero\.env`.
4. Enable the server. Its tools appear as `mcp:<server>:<tool>` at minimum tier R2; destructive or mutating tools are R3.
5. MCP output is untrusted: it is wrapped in `<untrusted_content>` and taints the turn, so later side-effecting calls ask for confirmation.

stdio servers are child processes tracked by the gate. Emergency Stop and Quit kill the whole tree.

## Local skills

Create `%USERPROFILE%\.nero\skills\<name>\skill.json` plus the entry file:

```json
{
  "name": "hello_skill",
  "version": "1.0.0",
  "description": "Returns a greeting.",
  "entry": "index.js",
  "tier": 1,
  "capabilities": ["network"],
  "parameters": {
    "type": "object",
    "properties": { "who": { "type": "string" } },
    "required": ["who"]
  }
}
```

```js
// index.js — runs in an isolated child process
module.exports = async (args) => ({ greeting: `Hi ${args.who}` });
```

Skills are disabled by default, executed in a forked child with a scrubbed environment, pinned by a recursive SHA-256 hash, and forced to at least R2 (R3 if they request `shell`, filesystem writes, or equivalent capabilities). Editing a pinned skill disables it automatically.

## Security

The short version: loopback-only server with `Host`/`Origin` checks and a session token, single-use UI nonces for approvals, taint escalation for untrusted content, automatic secret/PII redaction before storage or cloud calls, and hash-pinned skills/MCP. Read [SECURITY.md](SECURITY.md) for the threat model and the limits of those controls.

## Troubleshooting

**`better-sqlite3` fails to build.** Use Node 22 or 24 LTS. A source build needs Visual Studio C++ Build Tools; prebuilt binaries ship for LTS.

**SmartScreen or antivirus blocks `nero-ui.exe`.** The binary is unsigned. Check `SHA256SUMS` (`certutil -hashfile bin\nero-ui.exe SHA256`), then allow it. Global hotkeys (`pynput`), screen capture (`mss`) and PowerShell execution are common heuristic triggers.

**The port is in use.** Change `server.port`, delete `%USERPROFILE%\.nero\runtime.json`, and restart.

**No floating shell appears.** If `bin\nero-ui.exe` is missing, the launcher opens the browser UI. Build the shell with `cd src-tauri && cargo tauri build`.

**Rate limits / 429s.** Add more keys to slots 1–5; the Quota & Telemetry dashboard shows per-slot cooldowns and today's calls.

**Screen questions answer "privacy_blocked".** A blacklisted process or a private window is in front. Close it or switch `capture_scope` to `foreground_window`.

**A tool says `no_ui_client`.** Approvals require an open UI. Keep the window (or a browser tab) connected.

## Development

```bat
npm ci
node scripts/check.js
node --test
node scripts/secret-scan.js
```

Python helper tests:

```bat
python -m venv .venv
.venv\Scripts\python.exe -m pip install -r native\requirements.txt
.venv\Scripts\python.exe -m unittest discover -s native -t native -v
```

Release tooling:

```bat
node scripts/bump-version.js 3.2.0
node scripts/setup.js
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the session workflow and [docs/MANUAL_TESTS.md](docs/MANUAL_TESTS.md) for the end-to-end matrix that needs real hardware, keys or the Rust toolchain.

## License

MIT — see [LICENSE](LICENSE).