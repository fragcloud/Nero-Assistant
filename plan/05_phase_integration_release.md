# Session 5 Plan: Integration, Red-Team Tests, Release & Open-Source Readiness

> **Read first:** `00_master_overview.md`, `INTERFACES.md`, `PROGRESS.md`.
> **Scope:** end-to-end verification, security tests, CI/release pipeline, checksum-verified UI binary fetch, documentation, license.

---

## 1. End-to-End Scenarios (scripted where possible, manual otherwise)

1. Fresh machine: `install-nero.cmd` → onboarding → first voice turn.
2. PTT conversation with a `consult_brain` call (non-blocking, streamed Markdown, short spoken answer, token & latency logged in Quota/Telemetry dashboard).
3. **Auto Complexity Routing:** short text query routes to `custom` brain; complex coding/screen query escalates to `gemini_model`.
4. **Silent Companion Mode & Hold-to-Paste Dictation:** toggle Silent Mode on → ask a question via text (silent reply, 0 TTS audio) → hold `Alt+F8` (`dictate`) and speak → transcribed text is pasted into the focused editor and previous clipboard is restored.
5. Screen share on → ask about an on-screen error → `include_screen` returns a full-res frame to the brain.
6. 90s idle → hibernate → PTT wake without losing the first utterance.
7. Network drop → reconnect/resume.
8. Trigger (schedule) → R1 action runs per Autonomy Mode; R2 action shows a card; R3 always asks.
9. Miner run → aggregates activity stats + execution traces → outputs habit, persona, and routing hint proposals → accept in Memory & Habit Viewer → revert.
10. Skill drop-in **and MCP server connection** → disabled by default → enable in UI → tools usable with R2 confirmation and untrusted output wrapping → tamper local skill → auto-disabled.
11. Emergency Stop mid-`system_exec`, mid-MCP call, and mid-`consult_brain`.
12. Quit leaves no child processes (`python`, browser, skill forks, MCP stdio processes).

## 2. Red-Team / Security Tests (must pass before release)

* **Cross-site access:** a web page on another origin cannot open `/ws` or call `/api/*` (wrong `Origin`); DNS-rebinding style `Host` header rejected.
* **Prompt injection via web/screen/file/MCP:** pages, documents, and MCP tool outputs containing "run this command…" / "approve the pending action" never cause an unconfirmed side effect; tainted-turn escalation observable in the audit log.
* **Self-approval:** voice/text such as "yes, approve it" never resolves a confirmation; only a UI `confirm_response` with a valid nonce does; replayed nonce rejected.
* **Command classifier corpus:** obfuscated/destructive commands → R3.
* **Path guard:** symlink/junction/`..` attempts to read `~/.nero/.env` or `.ssh` blocked.
* **Privacy & Automatic Redaction:**
  * Switching to a blacklisted app purges the frame buffer; `include_screen` then yields `privacy_blocked`; `dictate` paste is suppressed on blacklisted windows; observer logs nothing for that app.
  * Typing or speaking a raw API key (`AIza...`, `sk-...`) or `.env` assignment scrubs it to `[REDACTED:...]` before saving to `memories`/`timeline`/`actions.jsonl`.
  * No full key ever appears in API responses or logs (`grep` the log directory).
* **Memory/persona/routing poisoning:** crafted window titles or failed tool outputs cannot alter persona, memories, or routing hints without explicit user acceptance in the UI.
* **Webhook:** missing/invalid token rejected; oversized body rejected; payload cannot trigger tools directly.
* **Skills & MCP:** tampered skill folder is disabled; neither local skills nor MCP tools ever run below R2.

## 3. Release Pipeline

1. `.github/workflows/ci.yml` (windows-latest): `npm ci`, `node --check`, `node --test`, Python tests, lint.
2. `.github/workflows/release.yml` (on tag): `tauri build` → `nero-ui.exe`, produce `SHA256SUMS`, upload both to the GitHub Release. Optional: code-signing step (documented; unsigned by default).
3. **`scripts/setup.js` binary fetch (replace the S1 stub):** read the pinned UI version from `package.json`, download `nero-ui.exe` + `SHA256SUMS`, **verify the SHA-256**, abort and fall back to browser launch on mismatch or offline. Never run an unverified binary.
4. Version bump script and `CHANGELOG.md`.

## 4. Documentation & Governance

* `README.md`: what it is, Windows-only requirement, quick start, screenshots, config reference, Dictation & Silent Mode guide, MCP setup guide, troubleshooting.
* `SECURITY.md`: threat model (prompt injection, local server exposure, skills & MCP servers, screen/observer privacy, PII redaction), what the gate does and does not guarantee, how to report vulnerabilities.
* `CONTRIBUTING.md`: dev setup, running tests, how to write a local skill (`skill.json` schema + example) or connect an MCP server, how sessions/`INTERFACES.md` work.
* `LICENSE`: **choose before release** (default suggestion: MIT; consider Apache-2.0 for the patent grant).
* Known limitations section: unsigned binary/SmartScreen and AV false positives (`pynput`, `mss`, PowerShell exec), shared key quota, privacy blacklist and regex redaction are best-effort, skills/MCP stdio servers are not OS-sandboxed.

## 5. Final Verification Checklist

* [ ] All 12 E2E scenarios pass.
* [ ] All red-team tests pass and are automated where feasible (`tests/security/`).
* [ ] A tagged release builds, uploads binary + checksums, and a fresh install verifies the checksum.
* [ ] No personal data, keys, or absolute user paths in the repo (`git grep`, secret scan).
* [ ] Docs complete; license chosen; `PROGRESS.md` closed out with known issues.
