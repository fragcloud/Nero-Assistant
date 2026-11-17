# Session 1 Plan: Foundation — Paths, Config, DB, Security & Redaction, Telemetry, Key Pool & Memory

> **Read first:** `00_master_overview.md`, `INTERFACES.md`, `PROGRESS.md`.
> **Scope:** everything later sessions build on. No Live, no screen, no UI beyond a minimal static page.
> **Out of scope:** Live gateway, tools, gate, Python, Tauri (stubs only).

---

## 1. Paths & Runtime Resolver (`server/paths.js`)

1. `NERO_HOME` = `process.env.NERO_HOME` or `~/.nero`. Auto-create `data/`, `logs/`, `skills/`.
2. Export `CONFIG_PATH`, `ENV_PATH`, `DB_PATH`, `RUNTIME_PATH`, `PERSONA_PATH`, `ACTIONS_LOG_PATH`.
3. Copy `nero.config.example.json` → `config.json` and `.env.example` → `.env` only if missing (the config loader in §2 handles upgrades).
4. Binary resolution (Windows-only): `resolveNpmBinary(pkg, exe)` → `./node_modules/.bin` (pinned local). `resolvePythonBin()` → `./.venv/Scripts/python.exe`. `resolveTauriBinary()` → `./bin/nero-ui.exe` or `null`.
5. Write `runtime.json` (port + `internal_token`) at boot with user-only ACL (`icacls` grant current user, remove inheritance).

## 2. Config (`server/knowledge.js`)

1. Schema exactly as in `INTERFACES.md` §7. `loadConfig()` deep-merges defaults, preserves unknown keys, runs `config_version` migrations, writes back if changed.
2. `saveConfig(patch)`: validate (types, ranges: `local_fps` 1–15, `live_max_fps` 1–2, `mic_sensitivity` 0.001–0.15, port 1024–65535, `brain.routing ∈ {"manual","auto"}`), atomic write (temp file + rename), emit `config_changed`.
3. `owner.timezone: "auto"` resolves via `Intl.DateTimeFormat().resolvedOptions().timeZone`.
4. Secrets never enter `config.json`.

## 3. Logger & Audit Writer (`server/logger.js`)

1. Daily rotating app logs in `~/.nero/logs/`; level from env; automatic secret redaction via `security.redactSensitive()`.
2. `appendAction(entry)` for `actions.jsonl` per `INTERFACES.md` §8, with 10 MB rotation. (Callers arrive in S2b; the writer exists now so schema is fixed.)

## 3b. Database & Migrations (`server/db.js`) + Telemetry Store (`server/telemetry.js`)

1. `better-sqlite3`, WAL mode, `foreign_keys=ON`.
2. `migrations[]` + `PRAGMA user_version` runner. Implement **migration v1** from `INTERFACES.md` §5 (including `memories`, `memories_fts`, `timeline`, `telemetry`, `meta`). Later sessions append v2/v3.
3. **`server/telemetry.js` (adopted from OpenJarvis):**
   * `recordCall({ provider, model, keySlot, callType, complexity, inputTokens, outputTokens, latencyMs, status, errorCode })` inserts into `telemetry` and emits `telemetry_update`.
   * `getSummary({ days = 7 })` returns per-key and per-model daily token totals, request counts, average/p95 latency, and 429 hit counts for the UI dashboard.
   * `pruneTelemetry(days)` runs daily based on `privacy.telemetry_retention_days`.
4. Test: running migrations twice is a no-op; a DB at v0 reaches v1; telemetry aggregation returns accurate per-key totals.

## 4. Server Skeleton, Security & PII Redaction (`server/index.js`, `server/security.js`, `server/events.js`)

1. `security.js`:
   * Host/Origin validation middleware (HTTP + WS upgrade), session-token check, `maskSecret()`, timing-safe compare, body-size limits, simple rate limiter.
   * **`redactSensitive(text)` (adopted from `isair/jarvis`):** deterministic scrubber that replaces Gemini keys (`AIza[0-9A-Za-z_-]{35}`), OpenAI/Anthropic/GitHub tokens (`sk-...`, `ghp_...`), Bearer headers, `.env`-style secret assignments (`*_KEY=...`, `*_TOKEN=...`, `PASSWORD=...`), PEM private key blocks, and credit-card/NIK-like long digit sequences with `[REDACTED:<TYPE>]`.
2. `events.js`: typed event bus + schema validation for every message in `INTERFACES.md` §2; unknown/invalid messages are dropped and logged. Broadcast helper `emit(type, payload)`.
3. `index.js`: Express static `public/` (inject session token into `index.html`), `/ws` (UI), `/internal` (stub accepting authenticated clients), `/api/settings` (GET masked / PUT validated), `/api/keys/validate`, `/api/memories` (GET list/search, POST create, PATCH update/pin, DELETE id) and `/api/telemetry` (GET summary), `/api/health`. Binds `127.0.0.1` only. Graceful shutdown hook (children cleanup added in S2b). Sediakan juga route `/api/data/wipe` (`scope: "memories"` di S1, diperluas ke `"activity"` dan `"all"` di S3) serta `/api/data/export` (backup JSON).
4. **Onboarding Mode:** with 0 API keys the server still boots and serves the UI; Live/brain features report `error: no_api_key`.
5. `scripts/dev-client.js`: CLI WS client (reads `runtime.json`) that prints all events and can send `text`, `confirm_response`, `emergency_stop`, `set_silent_mode`. This lets S2a/S2b/S3 be verified before the UI exists.

## 5. Key Pool & Hot-Reload (`server/keys.js`)

1. Load `GEMINI_API_KEY_1..5` and optional comma-separated `GEMINI_API_KEYS`; ignore empty; dedupe. Track `keySlot` (`1..5`) alongside each key so `telemetry.js` can attribute usage and 429s to a specific slot. 0 keys → Onboarding Mode.
2. **Error classification** (pure function `classifyError(err)` — unit-tested):
   * `429` per-minute → key cooldown (use `Retry-After` if present, else 60s), rotate to next healthy key.
   * Daily/quota-exhausted wording (e.g. "per day") → cooldown until next quota reset; log a hint.
   * `401/403` / `API_KEY_INVALID` → mark key `disabled` until it changes; surface to UI.
   * `400/404`/invalid payload → return error **without** rotating.
   * `5xx`/network → bounded retry with backoff, no key burn.
3. `reloadKeys()` and `saveEnvKeys(patch)`: atomic `.env` write, immediate in-memory apply, no restart. `validateKey(key)` makes one cheap call (ListModels) for the UI.
4. `getKeyStatusSummary()`: returns each configured slot (`1..5`), masked tail, current state (`healthy | cooldown | disabled`), cooldown remaining, and today's calls/tokens from `telemetry.js`.
5. UI note (for S4): five keys from the **same GCP project share quota**; rotation only helps across projects.

## 6. Memory Engine (`server/memory.js`)

1. **SSOT & Redaction:** all reads/writes via prepared statements; FTS5 kept in sync by triggers. No full-table rewrites. Every `remember()`, `updateMemory()`, and `appendTimeline()` call passes text through `security.redactSensitive()` before writing to SQLite when `privacy.redact_sensitive_context` is enabled. `exportBackupJson()` optional.
2. **API:** `remember({fact, category, tags, source, pinned})`, `updateMemory(id, patch)`, `forget(id)`, `listMemories(filter)`, `search(query)`, `rewindTimeline(fromId)`, `wipeAll()`.
3. **Dedup & conflicts:** `normalized` (lowercase, collapsed whitespace/punctuation) unique index → existing hit bumps `confidence`/`last_used_at`. Near-duplicates (FTS top hit with Jaccard ≥ 0.8) merge. `remember` returns the top 3 similar existing memories so the model can `update_memory`/`forget` contradictions; superseded rows get `superseded_by` + `status='archived'`.
4. **Layers:**
   * **M1 `coreMemories()`:** `pinned=1` OR category in `preference|rule|alias` with `status='active'`.
   * **M2 `relevant(query, k)`** + `getDeltaMemories(query, injectedIdsSet)`: score = BM25 (FTS5 prefix) + normalized keyword overlap + recency decay + `use_count` boost. Expose `scoreFn` so embeddings can plug in later.
   * **M3 `buildContextPacket()`:** local time (owner timezone), assistant name, owner nickname, matched memories, last 10–14 deduplicated timeline turns (all pre-redacted).
5. **Retention:** `pruneTimeline(days)` (config `privacy.timeline_retention_days`), run daily; non-pinned never-used memories untouched (user decides in UI).

## 7. Installer & Templates (`scripts/setup.js`, `package.json`)

1. `package.json`: `@google/genai`, `dotenv`, `express`, `ws`, `better-sqlite3`; `"engines": {"node": ">=20 <23"}` (target Node 20/22 LTS agar `better-sqlite3` selalu memakai prebuilt binary tanpa perlu Visual Studio C++ Build Tools); **exact-pinned** versions. Dev: none beyond `node:test`. (S2b/S3 add `croner`, `chokidar`, `systeminformation`, `tree-kill`.)
2. `setup.js` is idempotent and:
   * checks `process.versions.node` and logs a clear warning if running on an non-LTS odd Node version where native prebuilds may be missing;
   * creates `~/.nero/` + templates; **auto-generates `NERO_WEBHOOK_TOKEN`** (`crypto.randomBytes(32).toString("hex")`) if empty;
   * runs `npm ci`; creates `./.venv` and installs `native/requirements.txt` (pinned: `pynput`, `websockets`, `mss`, `Pillow`, `numpy`, `psutil`, `pyperclip`) — **no `sounddevice`**;
3. `.env.example` / `nero.config.example.json` per `INTERFACES.md` (zero personal data, `timezone: "auto"`).
4. `.gitignore`: `.env`, `data/`, `logs/`, `bin/`, `.venv/`, `node_modules/`, `runtime.json`.

## 8. Tests (`tests/*.test.js`, run with `node --test`)

* `keys`: `classifyError` table (429 vs daily vs 401 vs 400 vs 5xx), rotation with fake client, hot-reload, slot status summary.
* `memory`: 100 upserts are incremental (row IDs stable, no wipe), FTS finds prefix matches, dedup/merge, M1 selection, delta injection skips already-injected IDs, `rewindTimeline` truncates from target ID, `redactSensitive` strips embedded API keys before DB insert.
* `telemetry`: records calls per slot/model and aggregates daily token & latency metrics accurately.
* `db`: migrations idempotent.
* `knowledge`: deep-merge keeps user values & unknown keys; range validation rejects bad input.
* `security`: bad `Host`, bad `Origin`, missing session token → rejected; masked secret never contains the full key; `redactSensitive` catches Gemini/OpenAI/Bearer/.env secrets.

## 9. Verification Checklist

* [ ] `node scripts/setup.js` yields a clean `~/.nero/` (no personal data), generated webhook token, `.venv` without `sounddevice`.
* [ ] Server boots with 0 keys (Onboarding Mode) and with 1–5 keys.
* [ ] `curl` with a foreign `Origin`/`Host` header to `/api/settings` and `/ws` is rejected.
* [ ] `GET /api/settings` never returns a full key; `PUT` hot-reloads keys without restart.
* [ ] Saving a memory containing `AIzaSy...` or `OPENAI_API_KEY=sk-...` stores `[REDACTED:...]` in SQLite.
* [ ] `/api/memories` and `/api/telemetry` work with a valid session token.
* [ ] `node --check` on all JS; `node --test` green.
* [ ] `scripts/dev-client.js` connects and prints a `hello`/`state` exchange.
* [ ] `PROGRESS.md` updated.
