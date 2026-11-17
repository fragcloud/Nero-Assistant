# PROGRESS.md — Session Log

> The agent updates this file at the **end of every session**. The next session's agent reads it before touching code.

## Status

| Session | Status | Date | Notes |
| :-- | :-- | :-- | :-- |
| 1 — Foundation, Redaction, Telemetry & Memory | ✅ done | 2026-11-17 | Greenfield build, 59/59 tests green, setup + live smoke checks pass. See Session 1 notes below. |
| 2a — Live, Silent/Dictation, Brain & Complexity Router | ☐ not started | | |
| 2b — Gate, Screen, Paste Helper, OS, Skills & MCP | ☐ not started | | |
| 3 — Habit Observer, Trace Miner, Persona & Triggers | ☐ not started | | |
| 4 — Tauri UI, Audio, Memory Viewer & Quota Dashboard | ☐ not started | | |
| 5 — Integration, Red-Team & Release | ☐ not started | | |

## Session Log

### Session 1 — Foundation, Redaction, Telemetry & Memory

* **Done:**
  * `server/paths.js` — `NERO_HOME` resolver, auto-created `data/ logs/ skills/`, template seeding (`config.json`, `.env`), `resolveNpmBinary` / `resolvePythonBin` / `resolveTauriBinary`, `writeRuntime()` (atomic + `icacls` user-only ACL).
  * `server/knowledge.js` — defaults exactly per `INTERFACES.md` §7, deep-merge (unknown keys preserved), `config_version` migrations, range/enum/boolean validation, secrets rejected in config, atomic write + `config_changed`, `owner.timezone: "auto"` via `Intl`.
  * `server/security.js` — `redactSensitive()` (Gemini/`sk-`/GitHub/OAuth keys, Bearer/Basic, `.env` assignments, PEM blocks, 13–19 digit runs), `maskSecret`, timing-safe `safeEqual`, `checkRequestOrigin` (Host + Origin), `hostOriginGuard`, `requireSession`, fixed-window rate limiter, `sha256`.
  * `server/logger.js` — daily `nero-YYYY-MM-DD.log` with redaction + level from env, `appendAction()` for `actions.jsonl` (schema per §8, 10 MB rotation, 5 files).
  * `server/db.js` — `better-sqlite3`, WAL, `foreign_keys=ON`, `user_version` migration runner, migration v1 (`memories`, `memories_fts` + AI/AD/AU triggers, `timeline`, `telemetry`, `meta`).
  * `server/telemetry.js` — `recordCall` (+ `telemetry_update` event), `getSummary({days})` per-key/per-model/daily totals, avg + p95 latency, 429 counts, `getSlotUsageToday`, `pruneTelemetry`.
  * `server/events.js` — typed bus with schema validation for every §2 event (in/out directions), invalid frames dropped + logged, `emit()` broadcast helper.
  * `server/keys.js` — slot pool `GEMINI_API_KEY_1..5` + `GEMINI_API_KEYS` (dedupe), pure `classifyError` (429/minute, daily quota → next Pacific reset, 401/403 disable, 400/404 no rotate, 5xx/network bounded retry), `runWithRotation`, `reloadKeys`, `saveEnvKeys` (atomic `.env`), `validateKey` (ListModels), `getKeyStatusSummary` (masked tail + cooldown + today's calls/tokens).
  * `server/memory.js` — prepared statements only; redaction before every write; `remember` (exact-normalized dedupe, Jaccard ≥ 0.8 merge, returns top-3 similar), `updateMemory`, `supersede`, `forget`, `listMemories`, `search`/`relevant` (BM25 + overlap + recency + use_count, swappable `scoreFn`), `coreMemories` (M1), `getDeltaMemories`, `buildContextPacket` (M3), `appendTimeline`/`getTimeline`/`rewindTimeline`/`pruneTimeline`, `exportBackupJson`, `wipeMemories`/`wipeAll`.
  * `server/index.js` — Express + `ws` bound to `127.0.0.1`, Host/Origin guard on HTTP + upgrade, session token injected into `index.html`, `/ws` with `hello` handshake, `/internal` (token-gated stub), `/api/health`, `/api/settings` GET(masked)/PUT, `/api/keys/validate`, `/api/memories` CRUD + search, `/api/telemetry`, `/api/data/wipe` (`memories`) and `/api/data/export`, console-friendly stderr `error` handler, daily retention prune, graceful shutdown + `emergencyStop()` stub, onboarding mode with 0 keys.
  * `scripts/setup.js` (idempotent: Node check, home/templates, webhook token generation, `npm ci`/`npm install`, `.venv` + pinned Python deps), `scripts/dev-client.js` (runtime.json → WS, prints events, `text`/`confirm`/`stop`/`silent`), `scripts/check.js` (runs `node --check` on all JS).
  * `public/index.html`, `public/style.css`, `public/app.js` (minimal S1 bench: connection state, event stream, silent toggle, emergency stop), `public/worklets/pcm-capture.worklet.js` (Float32→PCM16 stub for S2a).
  * Templates: `package.json` (exact pins), `nero.config.example.json`, `.env.example`, `.gitignore`, `native/requirements.txt`.
  * Tests: `tests/{security,knowledge,db,telemetry,memory,keys,server}.test.js` — 59 tests.
* **Verification:** all checklist items pass.
  * `node scripts/setup.js` → clean `~/.nero` (templates only, generated `NERO_WEBHOOK_TOKEN`), `.venv` created with the 7 pinned deps and **no `sounddevice`**.
  * Boot with **0 keys** → `mode: onboarding` (health 200, WS hello → `state: idle`); boot with **5 dummy keys** in a throwaway home → `mode: ready`, 5 healthy masked slots.
  * Live curl checks on `http://127.0.0.1:4817`: `/api/health` 200; `--header=Host:evil.example` 403; `--header=Origin:http://evil.example` 403; `/api/settings` without token 401.
  * `GET /api/settings` never returns a full key (`****TAIL`), `PUT /api/settings` hot-reloads keys and config without restart.
  * Memory containing a Gemini key / `OPENAI_API_KEY=sk-...` is stored with `[REDACTED:GEMINI_KEY]` / `[REDACTED:ENV_SECRET]` (verified through `/api/memories` and raw SQLite).
  * `/api/memories` + `/api/telemetry` work with the session token; `/api/data/export` + `/api/data/wipe?scope=memories` verified.
  * `scripts/dev-client.js` connected and printed `hello` → `state idle` → clean close.
  * `node scripts/check.js` → 22/22 JS files pass `node --check`; `node --test` → **59 pass / 0 fail**.
  * `~/.nero` left clean (memories wiped, only templates + empty DB + logs + runtime.json).
* **Deviations from plan / INTERFACES.md:**
  * `package.json` `engines` is `">=22 <25"` (plan said `">=20 <23"`): `better-sqlite3@13.2.0` requires Node ≥22, and this machine runs Node 24.21.0 LTS. Prebuilt binary loads fine (ABI 137, SQLite 3.54.1), no Visual Studio toolchain needed. The odd/non-LTS runtime warning in `setup.js` remains.
  * `express@5.3.0` (current 5.x) instead of 4.x — `INTERFACES.md` never pinned a major; router/middleware usage is 5-compatible.
  * `loadConfig()` writes the merged config back whenever it differs from disk (not only on version bump), so `config.json` stays canonical while unknown keys are preserved.
  * `native/requirements.txt` was seeded in S1 because `setup.js` installs it; the Python code itself is still S2b.
  * Added `scripts/check.js` (not in the plan) as the single command for the "`node --check` on all JS" checklist item.
  * Extra `GEMINI_API_KEYS` entries (beyond slots 1–5) are assigned slots 6, 7, … so telemetry can still attribute them; the Settings summary always reports slots 1–5.
  * `POST /api/agent-webhook` validates `X-Nero-Token` but returns 501 until S2b; `/internal` accepts only token-authenticated clients and drops frames for now.
  * No `INTERFACES.md` edits were needed.
* **API facts verified:**
  * `better-sqlite3@13.2.0` + Node 24.21.0 → prebuilt binary, SQLite 3.54.1 (WAL, FTS5 `bm25()`, `RETURNING` all work).
  * FTS5 external-content table + triggers keep prefix search (`"kuber"*`) in sync on insert/update/delete.
  * `express@5.3.0`, `ws@8.23.0`, `dotenv@18.0.10`, `@google/genai@3.4.0` install cleanly (only `protobufjs` has an unapproved postinstall script; not required at runtime for S1).
  * Node 24 WAL files (`-wal`/`-shm`) appear next to `nero.db` as expected.
* **Stubs & TODOs for later sessions:**
  * `TODO(session-2a):` `/ws` binary frames (`[4-byte len][JSON][payload]`), `text` routing to Live/brain, `stream_chunk`/`transcript` producers, mic worklet wiring.
  * `TODO(session-2b):` `/internal` event ingestion (hotkeys, window heartbeat, frames, `paste_ack`), `/api/agent-webhook` payload handling, screen-share enable path, full Emergency Stop sequence (abort audio, tree-kill children, reject confirmations, purge frame, mute mic), `gate.js`/tool registry.
  * `TODO(session-3):` `/api/data/wipe` scopes `activity` and `all`, activity tables, persona/triggers/proposals routes.
  * `TODO(session-4):` real bubble UI, Memory & Habit Viewer, Quota/Telemetry dashboard, Silent Mode toggle in the shell.
  * Launcher `.cmd` files (`launcher/install-nero.cmd`, `start-nero.cmd`) were not created — not in S1 scope.
* **Known issues:**
  * `defaultValidateKey()` (ListModels via `@google/genai`) is only exercised with a fake validator in tests; it has not been run against a real key (no key available).
  * Windows-only ACL lock (`icacls`) is best-effort and silently skipped if it fails.
  * Long digit runs (13–19 digits) inside innocent text (e.g. compact timestamps) are redacted — intentional trade-off.
* **Open questions for the owner:**
  * Answer to the four open decisions below is still needed before S5.
  * Do you want key slot rotation to include cross-project keys from the start (affects `GEMINI_API_KEYS` UX in S4)?

## Template (copy per session)

### Session X — &lt;title&gt;
* **Done:** <what was built, files touched>
* **Verification:** <checklist items passed / failed, test results>
* **Deviations from plan / INTERFACES.md:** <what changed and why; if INTERFACES.md was edited, list the section>
* **API facts verified:** <e.g. Live API: resumption supported yes/no, non-blocking calls yes/no, model IDs validated>
* **Stubs & TODOs for later sessions:** `TODO(session-N): …`
* **Known issues:**
* **Open questions for the owner:**

## Open Decisions (owner)

* [ ] License (MIT vs Apache-2.0)
* [ ] Code signing certificate for `nero-ui.exe`?
* [ ] Is there legacy code to migrate from? (plan assumes greenfield)
* [ ] Confirm exact Live API model IDs available for the account
