# NERO 3.1 — Master Architecture & Implementation Overview

> **Audience:** Coding agent (`opencode` / Claude / Cursor) and contributors.
> **Read first, every session:** this file → `INTERFACES.md` → `PROGRESS.md` → the session file.
> **Execution:** Do **NOT** run the whole project in one agent session. Run the sessions below **in order**, verify each, update `PROGRESS.md`, then stop.

---

## 0. Rules for the Agent

1. Work only on the current session's scope. If something belongs to another session, leave a stub plus a `TODO(session-X)` and note it in `PROGRESS.md`.
2. `INTERFACES.md` is the contract (WS events, Python↔Node protocol, risk tiers, DB migrations, config schema). Do not change it silently. If you must, edit it and log the deviation in `PROGRESS.md`.
3. Never hardcode model IDs, ports, or paths. They come from `config.json` / `paths.js`.
4. Every session ends with: `node --check` on all new JS, `node --test` green, checklist ticked, `PROGRESS.md` updated.
5. Security baseline (section 4) is non-negotiable and is part of every session's definition of done.
6. Assume **greenfield**. If a legacy codebase exists, stop and ask for a tree + summary before replacing anything.

---

## 1. Decisions Locked for This Version

| # | Decision | Value |
| :-- | :-- | :-- |
| D1 | Platform | **Windows 10/11 only** (PowerShell, UIA, `.cmd`, `.exe`). No Unix branches. |
| D2 | Mic capture | **Browser only** (AudioWorklet). Python never touches audio. |
| D3 | Listening & Dictation | `ptt` (default, `F8`), `open_mic` (sensitivity-gated), **`dictate`** (`Alt+F8` hold-to-paste into active app), plus **`silent_mode`** (mutes voice/TTS while keeping text chat, dictation & tools active). |
| D4 | Screen FPS | **Local 5 FPS** capture + diff. **Live stream max 2 FPS**, 0 when static. |
| D5 | Model IDs | Config only (`live.model`, `brain.gemini_model`). Validated at startup via ListModels; never hardcoded. |
| D6 | Custom LLM & Routing | `base_url` + `model` in `config.json`; only the **key** in `.env`. Supports static provider (`gemini` \| `custom`) or **`auto` query-complexity routing**. |
| D7 | Dependencies | Pinned and local: npm tools in `./node_modules`, Python in `./.venv` with `requirements.txt`. No global-first. |
| D8 | Memory & Redaction | Lexical hybrid (FTS5 BM25 + keyword overlap + recency + use_count). **No embeddings** in v3.1. Sensitive PII/secrets are scrubbed via `redactSensitive()` before storage or cloud transmission. |
| D9 | Privacy & Telemetry | Observer on, window titles **not stored**, activity retention 60 days, timeline 90 days. Local SQLite `telemetry` tracks per-key token usage, latency & 429 cooldowns. |
| D10 | Miner & Trace Learning | Miner analyzes aggregated habit stats + execution traces (`actions.jsonl` + `telemetry`) to output **proposals** (habits, persona, tool-routing hints) that the user reviews/reverts. Never silently rewrites persona. |
| D11 | Skills & MCP | Supports both local `~/.nero/skills/` plugins and standard **MCP (Model Context Protocol)** servers (`stdio` / `sse`), gated at minimum Risk Tier **R2**. |

## 2. Glossary (these terms are not interchangeable)

* **Risk Tier R1 / R2 / R3** — how dangerous a single tool call is (auto / confirm / locked). Defined in `INTERFACES.md`.
* **Autonomy Mode** — `passive` | `assisted` | `autonomous`. How freely *proactive triggers* may act.
* **Memory Layer M1 / M2 / M3** — core pinned / relevant / context packet.
* **Interaction Mode** — `focus` | `casual` (personality), derived from the active window category.
* **Silent Companion Mode** — `silent_mode: true | false`. One-click mode that disables room voice listening and suppresses spoken TTS replies while keeping text chat, tools, and hold-to-paste dictation available.
* **Origin** — who started an action: `user` | `trigger` | `webhook` | `skill`.

## 3. Vision & Pillars

NERO is a lightweight, open-source **Personal AI Desktop Assistant** that (1) controls the PC, (2) adapts to the user's habits, and (3) acts proactively within bounded permissions.

| Pillar | Design |
| :-- | :-- |
| **Voice, Dictation & Live** | Single `live.model` gateway for audio + text + TTS. Supports **Silent Companion Mode** (text-only replies) and **Hold-to-Paste Dictation** (`Alt+F8` transcribes speech and pastes into the focused app). Uses native session resumption / context compression / GoAway where supported; exponential-backoff reconnect; 90s idle hibernation with pre-roll. |
| **Deep Brain & Router** | `consult_brain` → Gemini (1–5 key pool) **or** custom OpenAI-compatible vision LLM, with optional **query-complexity routing (`auto`)** that sends lightweight queries to the fast/custom model and escalates complex coding/math/vision tasks to `gemini_model`. Non-blocking tool call, streams Markdown to the UI, logs token/latency telemetry per key. |
| **Vision** | `native/screen_cap.py`: 5 FPS local capture, diff on a tiny grayscale thumbnail, only the **latest** frame kept in RAM, Live stream ≤2 FPS on change, full-res encoded lazily on request, privacy purge. |
| **Memory, Trace Learning & Autonomy** | SQLite SSOT with versioned migrations and pre-storage secret/PII redaction; observer → aggregated stats + **execution trace analysis** → miner proposals; `triggers.js` on top of the risk-tier gate. |
| **Skills & MCP Ecosystem** | Native support for local `~/.nero/skills/` plugins **and** external **MCP (Model Context Protocol)** servers (`stdio`/`sse`), all isolated in child processes and enforced through `gate.js` (minimum R2). |
| **UI** | Tauri floating bubble loading `http://127.0.0.1:<port>`; includes Silent Mode toggle, Quota & Latency dashboard, and interactive Memory & Habit Viewer. Prebuilt `.exe` from GitHub Releases (checksum-verified). |
| **Data isolation** | All personal data in `~/.nero/`. Repo stays 100% generic. |

## 4. Security Baseline (applies to every session)

1. Server binds `127.0.0.1` only; every HTTP/WS request validates `Host` and `Origin`; settings API needs a session token; secrets are write-only (masked on read).
2. Tool calls (built-in, local skills, and MCP tools) go through `gate.js`. Approval comes **only** from a UI `confirm_response` with a valid single-use nonce — never from model output, voice, or webhook.
3. Content from the screen, web, files, clipboard, webhooks, skills, and MCP servers is **untrusted data**, wrapped and flagged; it taints the turn and escalates side-effecting tools.
4. **Automatic PII & Secret Redaction (`security.redactSensitive`):** API keys, bearer tokens, `.env` assignments, private keys, and high-risk credential patterns are scrubbed before saving to `memories` / `timeline` / `actions.jsonl` and before sending text context to external cloud LLMs.
5. Skills and MCP servers are disabled until the user enables them; local skills are hash-pinned; minimum tier R2.
6. Emergency Stop is a first-class function (spec in `INTERFACES.md` §6).
7. Everything leaving the machine to a cloud LLM is either user-initiated or aggregated/redacted, and the user can see and delete it.

## 5. Repository Layout

```text
nero/
├── README.md  LICENSE  CONTRIBUTING.md  SECURITY.md
├── INTERFACES.md  PROGRESS.md
├── .gitignore  .env.example  nero.config.example.json  package.json
├── .github/workflows/{ci.yml, release.yml}
├── scripts/
│   ├── setup.js            # installer (S1), binary fetch + checksum (S5)
│   └── dev-client.js       # CLI WS client: prints events, sends confirm_response (S1)
├── launcher/{install-nero.cmd, start-nero.cmd}
├── bin/                    # nero-ui.exe (gitignored)
├── src-tauri/
├── native/                 # hotkeys (PTT + Dictate), window sentinel, screen_cap, paste helper
│   ├── main.py  hotkeys.py  window.py  screen_cap.py  requirements.txt
├── server/
│   ├── paths.js  knowledge.js  logger.js  db.js  security.js  events.js   # S1
│   ├── index.js  keys.js  memory.js  telemetry.js                         # S1
│   ├── persona.js  live.js  ai.js                                         # S2a (persona extended in S3)
│   ├── gate.js  tools.js  browser.js  skills.js  mcp.js  native.js        # S2b
│   ├── observer.js  miner.js  triggers.js                                 # S3
├── tests/                  # node:test, added every session
└── public/{index.html, style.css, app.js, worklets/pcm-capture.worklet.js}

~/.nero/
├── .env                    # GEMINI_API_KEY_1..5, CUSTOM_LLM_API_KEY, NERO_WEBHOOK_TOKEN (auto-generated)
├── config.json             # versioned, deep-merged with defaults
├── runtime.json            # port + internal token (written at boot, user-only ACL)
├── skills/
├── data/{nero.db, persona.json}
└── logs/{nero-YYYY-MM-DD.log, actions.jsonl}
```

## 6. Session Roadmap

| Session | File | Scope |
| :-- | :-- | :-- |
| 1 | `01_phase_core_storage_memory.md` | Paths, config, logger, DB migrations, PII/secret redaction, telemetry store, event bus, key pool, memory, installer, dev-client |
| 2a | `02a_phase_live_gateway_brain.md` | Live gateway, Silent Mode, dictation transcript routing, `consult_brain` + complexity router, token/latency telemetry, memory tools |
| 2b | `02b_phase_screen_os_bridge.md` | Gate + audit, native Python process (PTT + Dictate hold-to-paste), screen capture, OS tools, browser, local skills + MCP client, webhook |
| 3 | `03_phase_habit_persona_autonomy.md` | Observer, trace-driven miner (habits + persona + routing hints), persona, triggers, allow-rules |
| 4 | `04_phase_tauri_floating_ui.md` | Tauri shell, bubble UI + Silent Mode toggle, audio pipeline, Memory & Habit Viewer, Quota/Telemetry dashboard, MCP settings, onboarding |
| 5 | `05_phase_integration_release.md` | E2E + red-team tests, CI/release, checksum fetch, docs, license |
