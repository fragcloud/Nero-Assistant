# Changelog

All notable changes to NERO are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases use [Semantic Versioning](https://semver.org/).

## [3.1.0] — 2026-11-18

First release of the NERO 3.1 line. Windows 10/11 x64 only.

### Added

- Local-first Node server bound to `127.0.0.1` with `Host`/`Origin` validation, a per-boot UI session token, and a separate internal token for the Python helper and tray.
- SQLite storage with versioned migrations: memories with FTS5, timeline, telemetry, allow rules, MCP servers, activity log, sequences, habit suggestions, persona history, routing hints and triggers.
- Automatic secret and PII redaction before memory, timeline, trace or audit writes, and before cloud context.
- Gemini Live gateway with session resumption, context compression, GoAway reconnect, idle hibernation with pre-roll, barge-in, input/output transcription, Silent Companion Mode and hold-to-paste dictation.
- Deep Brain `consult_brain` for Gemini and OpenAI-compatible vision endpoints, streamed Markdown, token/latency telemetry, and optional query-complexity routing.
- Screen capture helper with 5 FPS local diff, ≤ 2 FPS Live streaming, lazy full-resolution frames, and fail-closed privacy checks that purge the frame buffer.
- Permission gate with R1/R2/R3 tiers, single-use UI nonces, taint escalation, autonomy matrix, R2 allow rules, PowerShell/CMD classification, path guards against `.ssh`, `.env`, browser profiles and junctions, plus a nine-step Emergency Stop.
- OS, file, window, clipboard, browser, desktop, search and media tools; local skills with SHA-256 pins; MCP client over stdio, HTTP and SSE.
- Habit observer, trace-driven miner with validated proposals, dynamic persona with hysteresis, and schedule/file/system/webhook/routine triggers.
- Tauri v2 floating shell with tray controls, audio worklet capture, 24 kHz playback, streaming Markdown, confirmation cards, Memory & Habit Viewer, Quota & Telemetry dashboard, Skills/MCP settings and onboarding.
- End-to-end and red-team test suites under `tests/e2e/` and `tests/security/`.
- CI and release workflows, checksum-verified `nero-ui.exe` download in `scripts/setup.js`, version bump script, secret scanner, README, SECURITY, CONTRIBUTING, manual test matrix and MIT license.

### Security

- Approvals come only from a UI `confirm_response` with a valid single-use nonce; no UI client means R2/R3 are denied.
- Untrusted tool, web, screen and MCP output is wrapped and taints the turn, raising side-effecting tools by one tier.
- Webhook payloads are token-gated, size-limited, rate-limited, and can never approve or directly invoke a tool.
- Skills and MCP servers are disabled until enabled, hash-pinned when local, and enforced at minimum R2.

### Known limitations

- The floating shell is unsigned; verify `SHA256SUMS` before running it.
- Redaction, screen blacklists and command classification are best-effort heuristics, not an OS sandbox.
- Cloud voice, dictation and vision require a provider key and were not exercised in CI.
- `cargo`/Rust is not required for the server or browser UI, only for building the native shell.