# NERO 3.1.1 — Complete Implementation Plan

## 1. Product Goal

NERO 3.1.1 is the first stability and autonomous-action release of a practical desktop AI assistant:

- No chat-session switching model is required.
- Direct commands, follow-up tasks, and background tasks remain the main interaction.
- Screen capture is opt-in.
- Every tool call goes through a deterministic server-side permission gate.
- Passive, assisted, and autonomous behavior is explicit.
- Jarvis/Friday-like capabilities are introduced without weakening security.

This document is planning-only and does not implement repository changes.

---

## 2. Confirmed Decisions

1. No persistent chat-session switching feature.
2. Primary interaction is direct instruction and task execution.
3. Autonomous mode:
   - R1 executes automatically.
   - R2 executes automatically without separate allow rules.
   - R3 requires UI or voice confirmation.
   - R4 is always blocked.
   - Taint and Emergency Stop cannot be bypassed.
4. Screen sharing is off by default and uses foreground-window-only capture.
5. Simple browser requests open in the user's active browser.
6. `agent-browser` is reserved for explicit automation.
7. Voice can express R3 intent, but server approval remains authoritative.
8. Server remains the authority for approvals, path checks, tiers, and shutdown.

---

## 3. Release Scope

### 3.1 Blockers

- Autonomous mode redesign.
- R3 UI and voice confirmation.
- Browser tool split.
- Path resolution and verification.
- Tauri CSP.
- Rust, Python, and Node CI.
- Consent state.
- Memory and UI pruning.
- MCP and skill lifecycle recovery.
- Safe trigger and task behavior.
- Installer/update hardening.
- End-to-end tests.

### 3.2 3.1.1 Features

- Unlimited Gemini key management.
- Per-key health/quota status.
- MCP reconnect and backoff.
- Skills failure isolation.
- Daily log cleanup.
- Field-level allow-rule matching.
- Config hot reload.
- Improved web search.
- Firefox compatibility.
- Dark/light/auto theme.
- Bubble visual refinement.
- DPI-aware positioning.
- MSI/NSIS and verified updates.
- Voice R3 confirmation.
- Stable background task state.
- FTS5 memory limits and hybrid-memory foundation.

### 3.3 Deferred to 3.2+

- Full semantic-memory replacement.
- Decisions API as a gate-independent classifier.
- Full proactive monitoring.
- Extended Thinking.
- Multi-agent Legion mode.
- Digital avatar.
- 24/7 environmental monitoring.
- Advanced UI element intelligence.
- 3D/on-screen drawing.
- Mobile remote control.

---

## 4. Architecture

The current architecture remains:

```text
Tauri / Browser UI
        |
        v
HTTP / WebSocket Server
        |
        v
Live Gateway + Brain Router
        |
        v
Tool Registry -> Permission Gate
        |
        +-> Core tools
        +-> OS tools
        +-> Browser controller
        +-> Local skills
        +-> MCP servers
        +-> Triggers/background tasks
        |
        v
SQLite + config + local memory
```

The Python helper remains responsible for Windows hotkeys, screen capture, window state, and dictation paste. Node remains server-authoritative.

### 4.1 Server Module Refactor

Reduce concentration in `server/index.js`:

- `server/routes/http.js`: REST routes.
- `server/routes/ws.js`: UI/internal WebSockets.
- `server/lifecycle.js`: startup/shutdown/emergency stop.
- `server/runtime.js`: component assembly.
- `server/contracts/events.js`: event validation.

Preserve test injection and public API behavior unless an intentional migration is documented.

### 4.2 Contract Rules

- Tool declarations specify tier, read-only status, taint behavior, timeout, and result shape.
- WebSocket events pass `server/events.js`.
- Binary frames retain `[length][header][payload]`.
- Config changes require defaults and validation.
- Persistence uses append-only migrations.
- Secrets never enter config, timeline, or audit.
- Audit output remains redacted.

---

## 5. Autonomous Mode

| Tier | Passive | Assisted | Autonomous |
|---|---|---|---|
| R1 | Automatic | Automatic | Automatic |
| R2 | UI confirm | UI confirm | Automatic |
| R3 | UI/voice confirmation | UI/voice confirmation | UI/voice confirmation |
| R4 | Blocked | Blocked | Blocked |

Rules:

- R2 in autonomous mode does not require allow rules.
- R2 remains denied under taint.
- R3 never auto-executes.
- R4 cannot be confirmed.
- Trigger, webhook, and background origins use the same gate.
- Passive mode cannot execute side-effecting triggers.
- Emergency Stop aborts confirmation and task state.

Implementation:

1. Make autonomous policy explicit in `gate.check()`.
2. Return clear audit reasons: `r1_auto`, `r2_autonomous`, `r2_confirmed`, `r3_confirmed`, `r4_blocked`.
3. Separate user-origin and trigger-origin behavior.
4. Add tests for every mode/tier/taint combination.
5. Keep R3 full-argument display and server-enforced delay.

---

## 6. R3 Voice Confirmation

Voice is an optional confirmation channel, not the approval boundary.

### Flow

1. Server creates R3 confirmation.
2. Server creates random nonce.
3. Server emits full args and voice prompt.
4. UI shows approve/reject controls.
5. Server blocks execution until minimum delay is elapsed.
6. ASR returns exact intent.
7. UI and server remain connected.
8. Server consumes nonce and executes once.

### Accepted Intent

- Positive: `yes`, `approve`, `confirm`, `continue`.
- Negative: `no`, `cancel`, `stop`, `reject`.

Ambiguous or partial intent is rejected.

### Security

- Voice cannot emit or guess nonce.
- Voice cannot lower tier.
- Voice cannot approve R4.
- Voice cannot approve tainted R3.
- 10-second timeout rejects.
- UI approval remains available.
- R3 also permits direct UI click approval.
- UI nonce remains single use.
- Emergency Stop invalidates pending approval.
- Recognition failures fall back to UI.

### Failure Behavior

- No recognition: UI remains open.
- Unclear phrase: no approval.
- Timeout: auto-cancel.
- Stop/interrupt: reject and abort.
- Speech unavailable: UI-only mode.

---

## 7. Browser Tool

### Simple Requests

Open in the user's active/default browser:

- Open URL.
- Search.
- Navigate.
- Read active tab when safely available.

URL validation remains mandatory.

### Explicit Automation

Use `agent-browser` only for:

- Multi-step workflow.
- DOM actions.
- Click/type/submit.
- Extraction.
- Snapshot.
- Browser session automation.

### Tiers

- Read/scroll/navigation: R1 unless tainted.
- Click/type/select: R2.
- Submit/send/payment/login: R3.
- Download/write: R2/R3 according to destination.
- `file:`, `javascript:`, NERO localhost, private/SSRF targets: R4.
- Browser output remains untrusted.

Tests cover URL validation, sensitive intent, active-browser fallback, automation timeout, and child cleanup.

---

## 8. Path Verification

The model must:

1. Search or resolve a path.
2. Confirm target and type.
3. Execute.
4. Verify result.

Server rules:

- Normalize and resolve paths.
- Reject `.env`, `.ssh`, browser profiles, and unrelated-user paths.
- Reject traversal.
- Revalidate selected paths before write/delete.
- Permanent deletion remains R3.
- Recursive operations require confirmation.
- Recycle Bin behavior remains R2/R3 according to action.
- System prompt cannot replace path guard.

---

## 9. Screen and Privacy

First implementation:

- Off by default.
- Foreground-window-only.
- One-time or task-scoped capture consent.
- Process blacklist.
- Private title patterns.
- Pre/post-capture privacy checks.
- In-memory frame purge.
- Cloud-send consent separate from capture consent.
- No proactive 24/7 monitoring.

Consent fields:

```text
screen_consent
third_party_model_consent
observer_consent
redaction_choice
```

Behavior:

- User can revoke consent.
- Emergency Stop purges frame.
- Cloud provider sees frames only after consent.
- Full frames are tainted.
- Process blacklist remains best effort.
- `monitor` capture is deferred.

---

## 10. Memory

Keep SQLite/FTS5 as the source of truth.

### 10.1 3.1.1

- Bounded timeline.
- Bounded UI messages.
- Memory pin/delete.
- Redaction before persistence.
- Provenance metadata.
- Memory result limits.
- Timeline and activity retention.
- No automatic room-transcript memory.
- No session-switching UI.

### 10.2 Future Semantic Foundation

Prepare optional embedding migrations:

- FTS5 candidate search.
- Embedding reranking.
- FTS5 fallback.
- Local vector storage.
- Provider/model metadata.
- Privacy applied before embedding.
- Background timeout and failure recovery.

Semantic memory replaces FTS5 only after reliable hybrid retrieval tests.

---

## 11. Key Pool

Remove fixed UI limit.

Storage:

- `.env` remains initial storage.
- Named slots and extras support unlimited entries.
- Mask key responses.
- Never persist keys in config/timeline.
- Platform credential storage may replace `.env` in a later phase.

Track:

- Configured.
- Validating.
- Healthy.
- Invalid.
- Cooldown.
- Rate limited.
- Quota warning.
- Daily calls/tokens.

Pool categories:

- Generative.
- Embedding.
- Decision.

Embeddings and Decisions remain inactive in 3.1.1 unless explicitly enabled.

---

## 12. Provider Reliability

- Provider/model timeouts.
- Bounded retries.
- Key rotation for 429.
- Fallback provider.
- Circuit breaker.
- No retry for invalid credentials.
- Cancel provider stream on interrupt.
- Cancel playback on Emergency Stop.
- Keep provider/model in config.

Telemetry:

- Provider.
- Model.
- Key slot.
- Call type.
- Complexity.
- Tokens.
- Latency.
- Status.
- Error code.

---

## 13. MCP

For stdio:

- Track process and process tree.
- Bounded exponential reconnect.
- Re-register tools after reconnect.
- Unregister stale tools.
- Scrub environment.
- Emergency Stop kills process tree.
- No automatic secret argument embedding.

For HTTP/SSE:

- Reconnect transport.
- Abort stale streams.
- Bound request timeout.
- Mark disconnected state.
- Keep tool names stable.

No server is re-enabled after crash unless policy permits.

---

## 14. Skills

- Disabled until enabled.
- Recursive hash pinning.
- Editing invalidates pin.
- Scrubbed child environment.
- Timeouts.
- Failure status in UI.
- R2 minimum tier.
- R3 for shell/filesystem write/equivalent.
- Process tree kill.
- Tool unregistration on crash.
- Plugin settings and audit.

---

## 15. Triggers and Tasks

Supported:

- Schedule.
- File.
- Webhook.
- System.
- Routine.

Policy:

- Passive never executes side effects.
- Assisted queues proposals.
- Autonomous executes R1/R2.
- R3 asks for UI/voice confirmation.
- Webhook is tainted.
- Exact action arguments are revalidated.
- Trigger cooldown remains enforced.
- Emergency Stop pauses triggers.

Task states:

```text
pending
running
waiting_confirmation
completed
cancelled
failed
```

Task state survives restart where safe. Completed tasks stay in UI/history according to retention.

---

## 16. Native and UI Pruning

### Native

- Limit `pasteCalls` to bounded ring.
- Recommended limit: 50 entries.
- Store text only if required.
- Clear stale entries.
- Emergency Stop may clear volatile paste state.

### UI

- Limit `ui.messages`.
- Remove DOM nodes and references.
- Bound confirmation and frame maps.
- Clear stale reconnect timers.
- Clear audio worklet buffers.
- Audit child and transport cleanup.

No unbounded array/map remains during long sessions.

---

## 17. Onboarding

Steps:

1. Identity.
2. API provider/key.
3. Microphone/speaker.
4. Privacy choices.
5. Review.

Close and "Do this later" set state `pending`, not complete.

Consent is:

- Saved server-side.
- Independently revocable.
- Shown before screen/cloud operations.
- Repeated for a materially new provider.
- Never inferred from key validation.

Emergency Stop is active outside onboarding.

---

## 18. Tauri and UI

### CSP

- Allow loopback HTTP and WebSocket.
- Reject wildcard remote resource.
- Reject inline scripts unless necessary.
- Minimize Tauri capabilities.

### Window

- Read DPI scale.
- Clamp against monitor bounds.
- Reposition on monitor change.
- Preserve bottom-right default.
- Support 125–200% scaling.

### Theme

- Dark/light/auto.
- Backdrop-filter with fallback.
- Semi-transparent bubble.
- Orb state visible.
- Listen/thinking/talking states distinct.

### Installer

- MSI/NSIS per-user installer.
- Start-at-login option.
- Desktop shortcut.
- Upgrade/uninstall.
- SHA256 and SHA512.
- Signed package when certificate exists.
- Unsigned warning.
- Manual update by default.

---

## 19. Config Watcher

Use bounded/debounced file watching.

Behavior:

- Parse fully before apply.
- Validate enums/ranges.
- Deep merge.
- Debounce partial writes.
- Roll back invalid changes.
- Restart components if needed.
- Emit only changed keys.
- Never expose secrets.

---

## 20. Logging and Diagnostics

Add:

- Daily rolling logs.
- Configurable retention.
- Redaction check.
- Structured error codes.
- Health per subsystem.
- Native status.
- MCP status.
- Provider status.
- Trigger status.
- Task status.

Redact:

- API keys.
- Auth tokens.
- PII.
- Clipboard text.
- Full tool arguments.
- Screenshots.

---

## 21. Security

Retain:

- Loopback binding.
- Host/Origin validation.
- UI session token.
- Internal token.
- Constant-time webhook token.
- 64 KB webhook limit.
- Single-use nonce.
- R3 delay.
- R4 block.
- Taint escalation.
- Secret redaction.
- Hash-pinned skills.
- Scrubbed process environments.
- Emergency Stop.

Add:

- Tauri CSP.
- Package checksum/signature verification.
- Browser SSRF/private-network validation.
- Field-level allow rules.
- Release secret scan.
- Threat-model tests.

No model-based classifier replaces deterministic gate logic.

---

## 22. Allow-Rule Matching

Target field-level matching:

- Exact tool name.
- Field wildcard.
- Canonical values.
- Exact sensitive fields.
- Legacy `*` retained during migration.
- R3 never uses rules.
- Tainted R2 never uses rules.
- Autonomous R2 remains automatic.
- Revocation is immediate.

Migration:

- Rule schema version.
- Preserve legacy `arg_pattern`.
- Convert explicitly.
- Test key reorder and wildcard collision.

---

## 23. Web Search

Provider chain:

- DuckDuckGo.
- Brave Search API.
- SearXNG.
- Wikipedia.

Rules:

- Timeout.
- Dedupe.
- URL validation.
- Result cap.
- Untrusted output.
- Search remains R1 unless side effects follow.
- Page body not persisted unless user saves it.

---

## 24. Decisions API and Semantic Memory

### Decisions API

Optional 3.2 classifier for:

- Complexity.
- Intent.
- Screen triage.
- Routing hint.

It must not:

- Approve.
- Execute.
- Change tier.
- Remove taint.
- Replace gate logic.

### Semantic Memory

Hybrid retrieval:

1. FTS5 candidates.
2. Embedding rerank.
3. FTS5 fallback.
4. Local storage.
5. Redaction before embedding.
6. Provider pool timeout.

---

## 25. Jarvis-Like Experience

Foundation for 3.2+:

- Wake word.
- Push-to-talk.
- Animated stateful HUD.
- Answer streaming.
- Morning briefing.
- Task suggestions.
- Window/app awareness.
- Accessibility/UIA context.
- OCR fallback.
- Local Whisper/Piper.
- Voice interruption.
- Low-power mode.
- Remote dashboard.
- Digital avatar.
- Extended thinking.
- Multi-agent orchestration.
- Consent-based proactive work mode.

No 24/7 capture or fully autonomous screen monitoring is enabled in 3.1.1.

---

## 26. Testing

### Unit

- Gate mode matrix.
- R3 voice/nonce/delay.
- R2 taint.
- R4 block.
- Browser tiers.
- URL/path guard.
- Memory pruning.
- Key pool.
- Config watcher.
- Allow rules.
- Voice intent.
- Task transitions.
- MCP reconnect.

### Integration

- UI -> Live -> model -> tool -> gate -> result.
- Voice -> intent -> approval -> nonce -> execution.
- Active browser.
- Agent browser.
- MCP reconnect.
- Native reconnect.
- Screen opt-in.
- Privacy purge.
- Trigger and shutdown.
- Config reload.

### E2E

- Fresh install.
- Onboarding.
- API key.
- PTT.
- Dictation.
- Text chat.
- R2 approval.
- R3 UI approval.
- R3 voice approval.
- R3 timeout.
- Emergency Stop.
- Native crash reconnect.
- Browser workflow.
- MCP setup.
- Quit/upgrade.

### Manual

- Real hotkeys.
- Real microphone/speaker.
- DPI.
- Elevated paste.
- Monitor changes.
- SmartScreen.
- Antivirus.
- API limits.
- Screen privacy.
- Browser profile behavior.

---

## 27. CI and Release

Pull request:

```text
npm ci
npm run check
npm test
npm run secret-scan
python -m compileall native
python -m unittest discover -s native -t native
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

Release blocked unless:

- Package version matches tag.
- Node/Python/Rust tests pass.
- Secret scan passes.
- Installer passes.
- SHA checksum matches.
- Manual hardware matrix passes.
- Release notes document limits.

Artifacts:

- `nero-ui.exe`.
- MSI/NSIS package.
- Browser fallback.
- SHA256SUMS.
- SHA512SUMS.
- Release notes.
- Migration notes.
- Known limitations.

---

## 28. File Map

### Server

- `server/index.js`: lifecycle/routes split.
- `server/gate.js`: mode, taint, voice approval.
- `server/tools.js`: path/tool contracts.
- `server/browser.js`: browser split.
- `server/native.js`: bounded paste calls.
- `server/mcp.js`: reconnect.
- `server/skills.js`: failure isolation.
- `server/knowledge.js`: config watcher.
- `server/keys.js`: unlimited pool.
- `server/live.js`: voice confirmation/tasks.
- `server/triggers.js`: exact action/tasks.
- `server/db.js`: append-only migrations.
- `server/security.js`: redaction/URL validation.

### UI

- `public/app.js`: consent, pruning, key pool, voice confirmation.
- `public/index.html`: onboarding consent.
- `public/style.css`: theme/bubble.
- `public/audio-gate.mjs`: capture timeout.

### Native

- `native/main.py`.
- `native/screen_cap.py`.
- `native/hotkeys.py`.
- `native/window.py`.
- `native/test_native.py`.

### Tauri

- `src-tauri/tauri.conf.json`: CSP.
- `src-tauri/src/main.rs`: DPI/window bounds.
- `src-tauri/capabilities/*`: least privilege.

---

## 29. Implementation Phases

### Phase A — Security

1. Autonomous gate matrix.
2. R3 UI/voice confirmation.
3. Browser/path guard.
4. Tauri CSP.
5. Consent state.

Exit:

- R3 never auto-executes.
- Tainted R2 stays blocked.
- Emergency Stop aborts pending/running effects.

### Phase B — Reliability

1. Server split.
2. Config reload.
3. MCP reconnect.
4. Skill failure isolation.
5. Native reconnect.
6. Task state.
7. Memory pruning.

Exit:

- Child crash is isolated.
- Reconnect is bounded.
- State is recoverable.
- Lists/maps are bounded.

### Phase C — UX

1. Unlimited keys.
2. Browser split.
3. Theme.
4. DPI positioning.
5. Onboarding consent.
6. Allow-rule UI.
7. Task status UI.

Exit:

- Browser fallback works.
- UI is usable across DPI levels.
- Consent/key screens are complete.

### Phase D — Release

1. MSI/NSIS.
2. Update checker.
3. Signing support.
4. Rust/Python CI.
5. Manual hardware matrix.
6. Release documentation.

Exit:

- Packages build reproducibly.
- Failed tests block release.
- Upgrade/uninstall work.
- Checksums and signature are visible.

### Phase E — Jarvis Foundation

1. Voice intent.
2. Proactive suggestions.
3. Accessibility/UIA context.
4. OCR fallback.
5. Whisper/Piper fallback.
6. Low-power mode.
7. Remote dashboard prototype.

No 24/7 capture or fully autonomous proactive action is enabled until 3.2 security review.

---

## 30. Acceptance Criteria

NERO 3.1.1 is complete when:

- R tiers behave correctly in all modes.
- R3 works through UI and voice.
- Voice cannot approve tainted or ambiguous actions.
- Browser open and automation are distinguishable.
- Foreground capture is opt-in.
- API keys have no fixed UI limit.
- Config reload is validated.
- MCP/skills/native failures do not crash the server.
- UI/native state is bounded.
- CSP and loopback protections remain active.
- Rust/Python/Node/release checks pass.
- Upgrade/uninstall and browser fallback are verified.
- Privacy and cloud egress are documented.
- No session-switching feature is introduced.

---

## 31. Out of Scope

- Full digital avatar.
- Mobile app.
- 24/7 screen monitor.
- Cross-device orchestration.
- Room participation.
- Semantic-memory replacement.
- Decisions API as gate.
- Full multi-agent system.
- OS sandbox for every plugin.
- Offline guarantee for hosted features.
