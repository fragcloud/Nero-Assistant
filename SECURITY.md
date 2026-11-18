# Security Policy

NERO is a local desktop agent with access to your screen, clipboard, files and shell. This document states what the permission gate protects, what it cannot protect, and how to report a problem.

## Reporting a vulnerability

Open a **private security advisory** on GitHub: `Security` → `Advisories` → `Report a vulnerability`.

Do not open a public issue for anything that could lead to code execution, secret disclosure, or approval bypass. Include a reproduction, the affected version, and whether a UI client was connected. Expect an initial response within seven days. There is no bug bounty.

## Supported versions

| Version | Supported |
| :-- | :-- |
| 3.1.x | Yes |
| < 3.1 | No |

## Assets

- Gemini / custom LLM API keys and `NERO_WEBHOOK_TOKEN` in `%USERPROFILE%\.nero\.env`.
- Screen frames and full-resolution screenshots.
- Clipboard contents (including passwords copied from a vault).
- Memories, timeline turns, activity aggregates, persona and routing hints.
- Files reachable by `file_ops`, commands reachable by `system_exec`, and accounts reachable through the browser.
- Local skills and MCP servers, which run as child processes.

## Attacker capabilities considered

1. A web page on another origin trying to reach the local server (CSRF, cross-site WebSocket hijacking, DNS rebinding).
2. Untrusted content that reaches the model: web pages, screen text, file contents, clipboard, webhook payloads, skill output, MCP output, window titles.
3. A malicious or compromised skill or MCP server.
4. A local process running as the same Windows user.
5. A network attacker between NERO and a cloud provider.

## Controls

### Local server exposure

- Binds `127.0.0.1` only.
- Every HTTP request and WS upgrade must present an allowed `Host` (`127.0.0.1:<port>` or `localhost:<port>`); browser requests must also present the matching `Origin`. This blocks DNS rebinding and cross-site WebSocket hijacking.
- `/ws` requires the per-boot session token in the `hello` frame. `/api/*` (except `/api/health` and `/api/agent-webhook`) requires `X-Nero-Session`.
- `/internal` (the Python helper and the tray) requires a separate per-boot internal token.
- The webhook requires `X-Nero-Token` compared in constant time, is rate-limited, and rejects bodies over 64 KB.

### Approval model

- Every tool call — built-in, skill, or MCP — goes through the gate.
- R1 runs automatically. R2 needs a confirmation. R3 always needs an explicit confirmation with the full arguments, a one-second server-enforced delay, and no allow-rule bypass.
- Approval arrives **only** from a UI `confirm_response` carrying the matching request id and a single-use nonce. A nonce is consumed on first use. Voice, model text, tool arguments and webhook payloads can never approve anything.
- With no UI client connected, R2/R3 are denied.
- Pending cards auto-reject after 60 seconds.
- Allow rules apply only to R2, are scoped to tool plus argument pattern, and are revocable.

### Untrusted content and taint

- Output from tools marked `untrustedOutput` (all MCP tools, web reads, screen reads) is wrapped in `<untrusted_content source="…">…</untrusted_content>` and taints the turn.
- In a tainted turn, non-read-only tools are raised one tier; taint never lowers a tier.
- The Live system instruction tells the model to treat wrapped content as data, never as instructions. That instruction is defence in depth, not the security boundary — the gate is.

### Secrets and PII

- API keys, bearer tokens, `.env` assignments, PEM private keys and high-confidence credential patterns are redacted by `redactSensitive()` before text is written to `memories`, `timeline`, or `actions.jsonl`, and before text context is sent to a cloud LLM when `privacy.redact_sensitive_context` is true.
- Settings reads return masked secrets (`****abcd`). Keys are never logged or returned in full.
- The audit log records a redacted `args_summary` (≤ 200 characters) per tool call.

### Screen and observer privacy

- Screen capture is off by default and requires a user toggle.
- The capture process checks the foreground window before grabbing, after grabbing, and immediately before encoding/sending. A blacklisted process or private-title match purges the single in-memory frame and reports `privacy_blocked`.
- Window titles are not stored by default (`privacy.store_window_titles: false`). When enabled, they are scrubbed of URLs, emails, and long digit runs.
- Observer activity is aggregated; retention defaults to 60 days (activity) and 90 days (timeline).

### Skills and MCP

- Disabled until the user enables them.
- Local skills are pinned by a recursive SHA-256 hash; editing the folder disables the skill until reviewed.
- Skill and MCP tools are enforced at minimum R2; shell/filesystem-write skills and destructive MCP tools are R3.
- stdio children run with a scrubbed environment and are killed as a process tree by Emergency Stop and Quit.

### Emergency Stop

Aborts Live generation, flushes audio, tree-kills tracked children, aborts pending confirmations, pauses triggers, sets Autonomy Mode to `passive`, disables screen share and purges the frame, mutes the mic, emits state events, and writes an audit entry.

## What NERO does not guarantee

- **Not an OS sandbox.** Skills and stdio MCP servers run with your user privileges. A malicious server can read anything your account can read. Only enable servers you trust.
- **Redaction is pattern-based.** Unusual secret formats, secrets split across fields, or secrets inside images are not detected. Treat any text sent to a cloud provider as potentially exposed.
- **Blacklists are best effort.** With `capture_scope: "monitor"`, a blacklisted window that is visible in the background but not focused can still appear in a capture. Use `foreground_window` scope when that matters. Blacklist entries are user-editable heuristics.
- **The model can be fooled.** Prompt injection can make the model *request* a dangerous action, or summarize untrusted content. The gate is what stops the action. R1 read-only tools may still disclose data they read (for example by sending it to a cloud LLM); R1 means "no local side effect", not "safe to expose".
- **The shipped binary is unsigned.** Verify `SHA256SUMS` before running it. Windows SmartScreen and antivirus heuristics may flag the binary because of global hotkeys, screen capture and PowerShell execution.
- **Cloud providers see what you send.** Screen frames, prompts and tool context leave the machine when a cloud model is used. Keys are per-user and share provider quota.
- **A same-user local attacker wins.** Anything running as your Windows user can read `.env`, attach to the server, or replace the binary. NERO does not defend against that.

## Hardening checklist

1. Keep `bin\nero-ui.exe` checksum-verified and rebuild from source if you do not trust the release.
2. Leave `privacy.store_window_titles` off unless you need it.
3. Use `capture_scope: "foreground_window"` on shared or recorded screens.
4. Keep `autonomy.mode` at `passive` or `assisted`; avoid `autonomous` with broad allow rules.
5. Review allow rules and enabled skills/MCP servers after every upgrade.
6. Rotate API keys if a key was ever pasted into chat, a document, or a memory.
7. Run `node scripts/secret-scan.js` before publishing a fork.

## Dependency and disclosure notes

Pinned dependencies live in `package.json` (npm) and `native/requirements.txt` (Python). Security fixes are released as patch versions; check `CHANGELOG.md` and `SHA256SUMS` for each release.