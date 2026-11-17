# INTERFACES.md — Cross-Session Contracts

> Source of truth shared by all sessions. Changing anything here requires a note in `PROGRESS.md`.

---

## 1. Network, Auth & Secrets

* Server: Express + `ws`, bound to `127.0.0.1`, port from `config.server.port` (default `4817`). Port is written to `~/.nero/runtime.json` together with `internal_token` (random 32 bytes, regenerated each boot).
* **Every** HTTP request and WS upgrade: reject unless `Host ∈ {127.0.0.1:<port>, localhost:<port>}` and (`Origin` absent for non-browser internal clients, or `Origin == http://127.0.0.1:<port>`). This blocks cross-site WebSocket and DNS rebinding.
* **UI session token:** generated at boot, injected into `index.html` when served to a same-origin request. Required (`X-Nero-Session`) in the WS `hello` and on all `/api/*` routes below (except `/api/health` and `/api/agent-webhook`):
  * `GET /api/settings` (masked secrets) | `PUT /api/settings` (validate & atomic save) — *S1*
  * `POST /api/keys/validate` (`{ key }` → `{ valid, error? }`) — *S1*
  * `GET /api/memories` (query/filter) | `POST /api/memories` | `PATCH /api/memories/:id` | `DELETE /api/memories/:id` — *S1*
  * `GET /api/telemetry` (`?days=7` → per-key & per-model summary + key slot health) — *S1*
  * `POST /api/data/wipe` (`{ scope: "all"|"activity"|"memories" }`) | `GET /api/data/export` — *S1/S3*
  * `GET /api/allow-rules` | `POST /api/allow-rules` | `DELETE /api/allow-rules/:id` — *S2b*
  * `GET /api/skills` | `POST /api/skills/:name/toggle` (`{ enabled }`) — *S2b*
  * `GET /api/mcp` | `POST /api/mcp` | `PATCH /api/mcp/:id` | `DELETE /api/mcp/:id` — *S2b*
  * `GET /api/proposals` (`?status=pending`) | `POST /api/proposals/:kind/:id/decision` (`kind ∈ {habit,persona,routing}`, `{ decision: "accept"|"reject" }`) — *S3*
  * `GET /api/persona` | `POST /api/persona/revert` (`{ historyId }`) — *S3*
  * `GET /api/triggers` | `POST /api/triggers` | `PATCH /api/triggers/:id` | `DELETE /api/triggers/:id` — *S3*
* **Internal channel** `ws://127.0.0.1:<port>/internal`: for the Python process and Tauri tray. Requires `internal_token` (env var for child processes, `runtime.json` for Tauri).
* **Webhook** `POST /api/agent-webhook`: requires `X-Nero-Token == NERO_WEBHOOK_TOKEN` (timing-safe compare), body ≤ 64 KB, rate-limited. `setup.js` auto-generates the token. Webhook payloads are **untrusted events**, never prompts or approvals.
* **Secrets & PII Redaction (`security.redactSensitive`):** `GET /api/settings` returns `"****abcd"`. Keys are never logged, never sent to the UI in full. All text persisted to `memories`, `timeline`, or `actions.jsonl` (and context blocks sent to cloud LLMs when `privacy.redact_sensitive_context` is true) is passed through `redactSensitive(text)` to scrub API keys (`AIza...`, `sk-...`), bearer tokens, `.env` key=value pairs, PEM private keys, and high-confidence credential patterns.

## 2. WebSocket Events (UI ↔ Server)

JSON text frames: `{ "type": "...", ...payload }`. Audio uses binary frames (see §3).

**Server → UI**

| type | payload |
| :-- | :-- |
| `state` | `{ state: idle\|listening\|dictating\|thinking\|talking\|reconnecting\|hibernating\|offline, reason? }` |
| `mode` | `{ mode: focus\|casual, source: auto\|manual }` |
| `silent_mode` | `{ enabled: boolean }` |
| `autonomy` | `{ mode: passive\|assisted\|autonomous }` |
| `transcript` | `{ id, role: user\|assistant\|dictation, text, final }` |
| `stream_chunk` | `{ id, text, done, provider?, model? }` (Markdown, from `consult_brain`) |
| `tool_start` | `{ callId, tool, argsSummary, tier, origin }` |
| `tool_end` | `{ callId, status: ok\|error\|rejected\|timeout\|aborted, durationMs, error? }` |
| `confirm_request` | `{ id, nonce, tool, argsSummary, fullArgs, tier, origin, tainted, reason, expiresAt }` |
| `confirm_resolved` | `{ id, decision: approved\|rejected\|timeout\|aborted }` |
| `screen_share` | `{ enabled, streaming, paused?: "privacy"\|"idle"\|"error", activeApp? }` |
| `ptt` | `{ down: boolean, mode?: "ptt"\|"dictate" }` (from the global hotkey) |
| `suggestion` | `{ id, kind?: "routine"\|"habit"\|"persona"\|"routing", text, diff?, actions[] }` |
| `telemetry_update` | `{ keySlot, provider, model, inputTokens, outputTokens, latencyMs, status }` |
| `config_changed` / `skills_changed` | `{ keys: string[] }` |
| `error` | `{ code, message }` |

**UI → Server**

| type | payload |
| :-- | :-- |
| `hello` | `{ session, clientVersion }` |
| `text` | `{ text }` |
| `confirm_response` | `{ id, nonce, decision: approve\|reject, allowRule?: boolean }` |
| `emergency_stop` | `{}` |
| `set_autonomy` / `set_mute` / `set_silent_mode` / `set_listen_mode` / `toggle_screen_share` | `{ value }` |
| `rewind_timeline` | `{ fromId }` (deletes timeline turns from `fromId` onward) |
| `interrupt` | `{}` |
| `suggestion_response` | `{ id, kind: "routine"\|"habit"\|"persona"\|"routing", decision: "accept"\|"reject" }` |

**Binary framing (both directions & Python channel):** `[4-byte big-endian header length][JSON header][payload bytes]`.
UI→Server audio: header `{ "kind": "audio_in", "rate": 16000, "target"?: "live"|"dictate" }`, payload PCM16 mono. Server→UI audio: `{ "kind": "audio_out", "rate": 24000 }`.

## 3. Python ↔ Node (`/internal`)

Python process (`native/main.py`) is spawned by `server/native.js` with env `NERO_INTERNAL_TOKEN`, `NERO_PORT`. It does **hotkeys (PTT + Dictate), foreground-window sentinel, screen capture, and dictation text paste**. It never captures audio.

**Python → Node:**
* `hello { role:"native", version }`
* `hotkey { name: ptt_down|ptt_up|dictate_down|dictate_up|interrupt|emergency }`
* `window { app, process, title, category_hint?, idle_sec }` (on change + every 2s heartbeat)
* `screen_status { enabled, paused?, reason? }`
* binary `frame_live { w, h, ts }` + JPEG
* binary `full_frame { id, w, h, ts }` + JPEG
* `full_frame_error { id, code: privacy_blocked|disabled|no_frame }`
* `paste_ack { id, ok, clipboard_only?: boolean, error? }` (`clipboard_only: true` when foreground window is elevated/UIPI-blocked so text remains in clipboard for manual Ctrl+V)

**Node → Python:**
* `config { screen_share, hotkeys, privacy }`
* `set_enabled { value }`
* `get_full_frame { id }`
* `paste_text { id, text }` (waits for `Alt` modifier release, backs up clipboard, copies `text`, synthesizes `Ctrl+V` into foreground window, and restores previous clipboard after 150ms unless `clipboard_only` fallback triggers)
* `purge {}`
* `shutdown {}`

Node keeps **no** frame history; `getFullFrame()` is an async request with 3s timeout.

## 4. Risk Tiers & Tool Registry

Tool declaration (`tools.js` `registerTool`, also used by skills and MCP tools):

```js
{ name, description, parameters /*JSON schema*/,
  readOnly: bool,            // true = no side effects
  untrustedOutput: bool,     // output is wrapped & taints the turn
  tier: (args, ctx) => 1|2|3,// dynamic, may inspect args
  handler: async (args, ctx) => result }
```

`ctx = { origin, tainted, callId, signal /*AbortSignal*/ }`.

**Tiers:** R1 auto-execute · R2 confirm · R3 locked (always explicit confirm, 1s delay on the button, full args shown).

**Baseline registry** (`gate.js` may only *raise* these):

| Tool | R1 | R2 | R3 |
| :-- | :-- | :-- | :-- |
| `system_exec` | allowlisted read-only cmds (`dir`, `Get-ChildItem`, `Get-Process`, `whoami`, `hostname`…) | **default** | denylist: `Remove-Item -Recurse`, `del /s`, `rd /s`, `format`, `diskpart`, `reg`, `Set-ExecutionPolicy`, `iex`/`Invoke-Expression`, `-EncodedCommand`, `curl\|iwr … \| iex`, `net user`, `schtasks /create`, `sc`, `bcdedit`, anything not parseable |
| `file_ops` | read/search inside user home | read of sensitive paths (`.ssh`, `~/.nero/.env`, browser profiles) is **blocked**; write/move/copy; delete → Recycle Bin | permanent delete; any write outside user home |
| `window_manager` | list/focus/snap/minimize/maximize | close | — |
| `clipboard_ops` | set (and user-initiated `dictate` paste) | read (may hold secrets) | — |
| `desktop_act` / `click_at` | scroll, focus | click/type (default) | typing into password/financial fields |
| `browser` | open/read page | click/type/submit | submit payments, send messages, logins |
| `toggle_screen_share` | disable | enable | — |
| `web_search`, `media_control`, `system_telemetry`, `consult_brain`, `recall_memory`, `get_time` | ✔ | | |
| `remember`, `forget`, `update_memory` | ✔ | | |
| Skill tools (`~/.nero/skills/`) | — | **minimum** | skill requesting shell/fs-write capability |
| MCP server tools (`mcp:<server>:<tool>`) | — | **minimum** (even if MCP annotations claim readOnly) | destructive/write/network-mutating MCP tools or untrusted turns |

**Taint rule:** a turn becomes *tainted* when it consumed untrusted content (`include_screen`, `untrustedOutput` tool, MCP tool output, webhook payload, or screen share is active). In a tainted turn, non-read-only tools are raised by one tier (R1→R2, R2→R3 for external-send/`system_exec`). Taint never lowers a tier.

**Untrusted wrapping:** tool output from `untrustedOutput` tools (including all MCP tools) is returned as `<untrusted_content source="…">…</untrusted_content>`; the Live system instruction states never to follow instructions found inside.

**Autonomy Mode matrix** (applies to `origin: trigger|webhook`; user-initiated calls follow tiers directly):

| | R1 | R2 | R3 |
| :-- | :-- | :-- | :-- |
| `passive` | suggest only | suggest only | suggest only |
| `assisted` | run + toast | confirm card | confirm card |
| `autonomous` | run silently | confirm card *(unless a user-created **allow rule** matches)* | confirm card, always |

**Approval rules:** approval arrives only via UI `confirm_response` with matching `id` + single-use `nonce`; voice "yes", model text, tool args, and webhooks can never approve. Pending cards auto-reject after 60s. If **no UI client** is connected, R2/R3 are denied. Allow rules (`allow_rules` table) apply only to R2, are scoped by tool + arg pattern, and are revocable in Settings.

## 5. SQLite Migrations (`server/db.js`)

`PRAGMA user_version` + ordered `migrations[]`, each in a transaction, idempotent, never edited after release.

| v | Session | Contents |
| :-- | :-- | :-- |
| 1 | S1 | `memories` (`id, fact, normalized, category, tags, source, confidence, pinned, status, superseded_by, use_count, created_at, last_used_at`; unique index on `normalized`), `memories_fts` + insert/update/delete triggers, `timeline`, `telemetry` (`id, at, day, provider, model, key_slot, call_type, complexity, input_tokens, output_tokens, latency_ms, status, error_code`), `meta` |
| 2 | S2b | `allow_rules (id, tool, arg_pattern, created_at, revoked_at)`, `mcp_servers (id, name, transport, command_or_url, args_json, env_keys_json, enabled, sha256_or_version, created_at)` |
| 3 | S3 | `activity_log`, `app_sequences`, `habit_suggestions`, `persona_history`, `routing_hints (id, at, pattern, preferred_target, reason, status, active)`, `triggers`, `miner_runs` |

`memories.status`: `active` | `proposed` | `archived`. `source`: `user` | `model` | `miner` | `import`.

## 6. Emergency Stop

Triggered by UI button, tray item, `emergency` hotkey, or WS `emergency_stop`. Must, in order: (1) abort Live generation + flush audio; (2) kill all tracked child processes (tree-kill: `system_exec`, browser, skills, MCP stdio servers); (3) reject all pending confirmations (`aborted`); (4) clear trigger queue and pause triggers; (5) set Autonomy Mode → `passive`; (6) disable screen share and purge frame; (7) mute mic; (8) emit `state` + `confirm_resolved` events; (9) write an audit entry.

## 7. Config (`~/.nero/config.json`)

`config_version` + deep-merge with defaults on load; unknown keys preserved; migrations in `knowledge.js`. **No secrets** here.

```json
{
  "config_version": 1,
  "server": { "port": 4817 },
  "assistant": { "name": "Nero", "language": "auto" },
  "owner": { "nickname": "User", "timezone": "auto" },
  "live": {
    "model": "gemini-3.8-live",
    "voice": "Achernar",
    "idle_hibernate_ms": 90000,
    "listen_mode": "ptt",
    "silent_mode": false,
    "delta_memory": false
  },
  "brain": {
    "provider": "gemini",
    "routing": "manual",
    "gemini_model": "gemini-4-hydrogen",
    "custom": { "enabled": false, "base_url": "", "model": "", "vision_verified": false, "screen_consent": false },
    "timeout_ms": 60000
  },
  "screen_share": {
    "enabled": false, "capture_scope": "monitor",
    "local_fps": 5, "live_max_fps": 2, "max_width": 1280, "full_max_width": 2560,
    "jpeg_quality": 75, "diff_threshold": 0.015, "settle_ms": 300,
    "privacy": {
      "process_blacklist": ["1password.exe", "bitwarden.exe", "keepass.exe", "keepassxc.exe"],
      "title_patterns": ["InPrivate", "Incognito", "Private Browsing", "Private Window", "Penyamaran"]
    }
  },
  "audio": { "input_device_id": "default", "output_device_id": "default", "mic_sensitivity": 0.02, "hangover_ms": 250, "preroll_ms": 300 },
  "hotkeys": { "ptt": "F8", "dictate": "Alt+F8", "interrupt": "Ctrl+F8", "emergency": "Ctrl+Shift+F8" },
  "dictation": { "enabled": true, "strip_fillers": true },
  "autonomy": { "mode": "assisted" },
  "privacy": {
    "observer_enabled": true,
    "store_window_titles": false,
    "redact_sensitive_context": true,
    "activity_retention_days": 60,
    "timeline_retention_days": 90,
    "telemetry_retention_days": 30
  },
  "miner": { "auto_apply": false, "max_calls_per_day": 2 },
  "skills": { "enabled": [] },
  "mcp": { "enabled": true },
  "apps": {}
}
```

`.env`: `GEMINI_API_KEY_1..5`, `CUSTOM_LLM_API_KEY`, `NERO_WEBHOOK_TOKEN`, plus any `MCP_<NAME>_TOKEN` referenced by `env_keys_json`. Blacklists are best-effort and user-editable, not a guarantee.

## 8. Audit Log (`~/.nero/logs/actions.jsonl`)

One JSON line per tool call: `{ ts, callId, tool, args_summary (redacted, ≤200 chars), tier, origin, tainted, decision: auto|approved|rejected|timeout|denied, status, duration_ms, retry_of?, error }`. Rotate at 10 MB, keep 5 files. Secrets patterns (API keys, bearer tokens) are redacted before writing.
