# Session 3 Plan: Habit Observer, Trace-Driven Miner, Adaptive Persona & Autonomy Triggers

> **Read first:** `00_master_overview.md`, `INTERFACES.md`, `PROGRESS.md`.
> **Scope:** observer, trace-driven miner (habits + persona + routing hints), dynamic persona, triggers. The risk-tier gate already exists (S2b); this session builds **on top of it**.
> **Out of scope:** UI cards for suggestions/confirmations (S4) — verify via `scripts/dev-client.js`.

---

## 1. Migration v3 (`server/db.js`)

Add tables: `activity_log (id, at, hour_of_day, day_of_week, app_name, window_title NULL, category, duration_sec)`, `app_sequences (id, at, sequence_key, apps_json)`, `habit_suggestions (id, sequence_key, state: pending|accepted|rejected, created_at)`, `persona_history (id, at, source, json, active)`, `routing_hints (id, at, pattern, preferred_target, reason, status, active)`, `triggers (id, type, spec_json, enabled, created_by, cooldown_sec, last_run_at)`, `miner_runs (id, at, status, summary)`.

## 2. Observer (`server/observer.js`)

1. **Source:** consumes `window` events from the Python sentinel (S2b) — no PowerShell polling from Node. Coalesce consecutive samples of the same app into one duration block (flush on change/idle/shutdown). Treat `idle_sec` > 300 as away (no logging).
2. **Privacy:**
   * Respect `privacy.observer_enabled` (toggle, takes effect immediately).
   * Windows matching the privacy blacklist are **skipped entirely** (not even the app name stored).
   * `privacy.store_window_titles` default **false**: store `app_name` + `category` only. If enabled, titles are redacted via `security.redactSensitive()` (plus emails, long digit runs, URL query strings) before storage.
   * Retention: nightly purge by `privacy.activity_retention_days`. `wipeActivity()` for the UI "delete all data" button.
3. **Classification:** coarse categories `coding | browser | terminal | media | gaming | documents | communication | other` via process-name map + user-overridable rules in config.
4. **Workflow co-occurrence:** record ordered app sets opened within a 5-minute window into `app_sequences` using a canonical `sequence_key` (sorted app names).

## 3. Pattern & Trace Miner (`server/miner.js`)

1. **Schedule:** once per day when the PC is idle (`idle_sec` ≥ 600), plus manual trigger. Respect `miner.max_calls_per_day`; skip if no key / brain unavailable.
2. **Input is aggregated locally, never raw (combines Habit Stats + OpenJarvis Trace Analysis):**
   * **Habit stats:** per-hour category histograms, top apps, frequent sequences.
   * **Execution & Routing Traces (from `actions.jsonl` + `telemetry`):** per-tool success/failure/retry rates (`retry_of` chains), common error codes (e.g., UIA scroll/click failures vs keyboard fallback success), and per-model latency/429 rates across `low` vs `high` complexity queries.
   * No window titles, no timeline text, no raw tool outputs. The prompt tells the model all data is untrusted statistics.
3. **Output is a strict JSON schema** validated before use:
   * **Habit rules:** `text` ≤ 200 chars, no URLs/commands/shell syntax.
   * **Persona fields:** strict enums and bounds (`base_tone` enum, `humor_level` 0–1, `verbosity` enum, trigger categories ⊂ known categories).
   * **Trace-Driven Routing & Tool Hints (`routing_hints`):** bounded rules (e.g., `{ pattern: "scroll_failure_in_app", preferred_target: "pagedown_fallback", reason: "..." }` or `{ pattern: "short_summary", preferred_target: "custom", reason: "..." }`) validated against an allowlist of known tools/targets.
   * Invalid output → discard + log.
4. **Proposals, not silent writes:** habit rules saved to `memories` with `source:'miner'`, `status:'proposed'`; persona changes saved as a new `persona_history` row (`active=0`); routing/tool hints saved to `routing_hints` (`status:'proposed'`, `active=0`). User accepts/rejects via `suggestion` events/UI (S4); accepting activates. `miner.auto_apply` default **false**; even if true, only bounded fields apply and a "revert" is always available.
5. **Revert & API/WS Wiring:** Implement `revertPersona(historyId)` and `toggleRoutingHint(id, active)`; `~/.nero/data/persona.json` is always a rendering of the active history row. Wire `GET /api/proposals`, `POST /api/proposals/:kind/:id/decision`, `GET /api/persona`, `POST /api/persona/revert`, and the WS `suggestion_response` event handler in `server/index.js` per `INTERFACES.md` §1–§2.

## 4. Dynamic Persona (`server/persona.js`)

Extend the S2a stub (signature unchanged): `buildDynamicSystemPrompt({ category, mode, memories, hints, routingHints })`.

1. Injects `assistant.name`, owner nickname, language, active persona fields, M1 core memories.
2. **Mode selection** from the active window category via `persona.json` `focus_mode_rules` / `casual_mode_rules`, with **debounce + hysteresis**: a new mode must hold for ≥ 90s before switching; manual UI override wins until cleared.
3. **Mid-session application:** system instructions are fixed at connect, so on a mode change send a short context message through the single-writer queue (only when state ≠ `talking`) and also use the new prompt at the next (re)connect. Emit `mode` events.
4. **Self-correction & trace hints:** from `actions.jsonl` and active `routing_hints`, aggregate the last N failures locally (tool + error class) plus accepted trace hints, keep ≤5 short sanitized hints so the model avoids repeating failed tool strategies. Never include raw args or outputs.
5. Default `persona.json` shape as in the original plan (`assistant_name`, `base_tone`, `language_mix`, `humor_level`, `focus_mode_rules`, `casual_mode_rules`).

## 5. Triggers (`server/triggers.js`)

Deps (pinned): `croner`, `chokidar`, `systeminformation`.

1. **Trigger types:** schedule (cron), file watcher (folder clutter threshold, debounced), system (high RAM/CPU, low battery), webhook completion (from S2b), routine suggestion.
2. **Execution path:** a trigger's action is one of `notify`, `tool call`, or `prompt`. Tool calls run with `origin: 'trigger'` **through `gate.js`** — the Autonomy Mode × Risk Tier matrix in `INTERFACES.md` §4 decides what happens. Triggers never bypass or reimplement the gate.
3. **Proactive etiquette:** global cap (e.g. 4 proactive messages/hour), per-trigger cooldown, quiet hours, dedupe. In **Focus Mode** (`proactive_interrupts:false`) or **Silent Companion Mode** (`live.silent_mode:true`), proactive items become silent toasts/`suggestion` events, never spoken audio. A proactive trigger is a Live **wake source** (S2a hibernation).
4. **Routine suggestion:** when the same 2–3 step sequence is seen ≥3 times across ≥2 distinct days, emit one `suggestion` offering to turn it into a trigger/skill shortcut. Record in `habit_suggestions`; **rejected = never offer again**.
5. **Allow rules:** a confirmation card for a routine can offer "always allow this" → creates a scoped R2 `allow_rule` (tool + arg pattern), listed and revocable in Settings. Never for R3.
6. `emergencyStop` pauses all triggers until the user re-enables them.
7. **REST API Wiring:** Wire `GET/POST/PATCH/DELETE /api/triggers` and extend `POST /api/data/wipe` (`scope: "activity" | "all"`) in `server/index.js` so S4's Automations and Privacy tabs work out of the box.

## 6. Tests

* Observer: coalescing, idle skip, blacklist skip, title redaction, retention purge.
* Miner: schema validation rejects malformed/injected output; trace analyzer extracts tool retry/failure stats accurately; proposals (habits, persona, routing hints) are not active until accepted; revert restores previous persona.
* Persona: debounce (no flip-flop on rapid window switching), manual override, hint sanitization.
* Triggers: matrix behavior per Autonomy Mode, cooldown/rate limits, Focus Mode and Silent Mode suppress speech, suggestion fires once at threshold and never again after reject.

## 7. Verification Checklist

* [ ] `activity_log` fills with categories only (no titles by default); CPU overhead negligible; blacklisted apps never appear.
* [ ] Toggling `observer_enabled` off stops logging immediately; `wipeActivity()` empties the tables.
* [ ] Miner aggregates both activity stats and `actions.jsonl`/`telemetry` traces; proposals appear as `proposed`; nothing changes until accepted; revert works.
* [ ] A window-title containing "ignore previous instructions…" cannot alter persona or memory (titles aren't even sent).
* [ ] Switching IDE ↔ media changes mode only after the debounce window.
* [ ] A R2/R3 trigger action emits `confirm_request` (visible in `dev-client.js`) and does not run until approved.
* [ ] `node --check`, `node --test` green. `PROGRESS.md` updated.
