# End-to-end test matrix

The release checklist requires twelve end-to-end scenarios. Everything that can run without a microphone, a real provider key or a Rust toolchain is scripted; the rest is a manual pass with the exact steps that matter.

Run the automated part first:

```bat
node scripts/check.js
node --test
.venv\Scripts\python.exe -m unittest discover -s native -t native -v
node scripts/secret-scan.js
```

| # | Scenario | Automated evidence | Manual pass |
| :-- | :-- | :-- | :-- |
| 1 | Fresh machine: installer → onboarding → first voice turn | `tests/e2e/agent_flows.test.js` (fresh home boots `onboarding`, UI is served with an injected token); `tests/ui_serve.test.js` | Run `launcher\install-nero.cmd` on a clean profile, complete the wizard, press `F8` and speak |
| 2 | PTT turn with `consult_brain` (non-blocking, streamed Markdown, short spoken answer, telemetry) | `tests/e2e/agent_flows.test.js` drives a real WS client: `tool_start` → `stream_chunk` → `tool_end`, `tool_response` with `WHEN_IDLE`, telemetry row written | Speak a question that needs the brain; confirm the spoken answer is short and the dashboard shows tokens/latency |
| 3 | Auto complexity routing (cheap → custom, hard → Gemini) | `tests/e2e/agent_flows.test.js` and `tests/ai.test.js` with a fake SSE endpoint and fake Gemini client | Configure an OpenAI-compatible endpoint, set `brain.routing: "auto"`, ask a short question then a coding/vision question, check `provider` in the stream events |
| 4 | Silent Mode + hold-to-paste dictation | `tests/e2e/agent_flows.test.js` (silent turn emits no `audio_out`; dictation frames produce a `dictation` transcript and call `native.pasteText`); `tests/live.test.js`; `native/test_native.py` | Toggle Silent, ask via text (no audio), then hold `Alt+F8` in Notepad and verify the paste plus clipboard restore |
| 5 | Screen share → on-screen error question returns a full-res frame | `tests/e2e/agent_flows.test.js` (fake native returns a JPEG; `include_screen` attaches `inlineData`; `privacy_blocked` yields no image) | Enable screen share, show an error dialog, ask about it; then switch to a blacklisted app and confirm `privacy_blocked` |
| 6 | 90s idle → hibernate → PTT wake keeps the first utterance | `tests/live.test.js` (manual clock: hibernate, 3s pre-roll flush, wake) | Leave NERO idle for 90s, press `F8` and speak immediately; the first words must not be lost |
| 7 | Network drop → reconnect/resume | `tests/live.test.js` (backoff schedule, resumption handle on reconnect/GoAway) | Disable the network mid-answer, restore it, confirm the state returns to `idle` and a new turn works |
| 8 | Trigger → R1 runs, R2 card, R3 always asks | `tests/e2e/agent_flows.test.js` (trigger fired over HTTP; R1 runs, R2 emits `confirm_request`, R3 confirms regardless of allow rules); `tests/triggers.test.js` | Create a schedule trigger with a `get_time` action and one `file_ops` write; confirm the card appears in `assisted` and `autonomous` |
| 9 | Miner → habit/persona/routing proposals → accept → revert | `tests/e2e/agent_flows.test.js` (injected generator, proposals visible, accept via WS, persona revert via HTTP); `tests/miner.test.js` | Run a real miner pass after a few days of activity; accept a habit and revert the persona in the viewer |
| 10 | Skill drop-in + MCP server: disabled → enable → R2 confirm → untrusted wrap → tamper disables | `tests/skills_mcp.test.js` (real server, stdio MCP child, SHA-256 tamper, Emergency Stop kill); `tests/security/redteam.test.js` (skill toggle over HTTP, tamper auto-disable) | Drop a skill folder, enable it in Settings, trigger a tool call, edit the folder and confirm it disables |
| 11 | Emergency Stop mid-`system_exec`, mid-MCP, mid-`consult_brain` | `tests/security/redteam.test.js` (stop aborts a running child and pending confirmations); `tests/skills_mcp.test.js` (MCP child killed); `tests/live.test.js` (brain abort) | Start a long command, hit Emergency Stop, verify the tray, screen share, mic, triggers and autonomy all reset |
| 12 | Quit leaves no child processes | `tests/e2e/agent_flows.test.js` asserts the gate tracked-child count and pending confirmations are zero after `close()`; `tests/skills_mcp.test.js` checks the MCP PID is gone | Quit from the tray, then check Task Manager for `python.exe`, `agent-browser`, skill forks and MCP stdio children |

## Red-team coverage

| Attack | Test |
| :-- | :-- |
| Foreign `Origin`/`Host`, missing session token | `tests/security/redteam.test.js`, `tests/server.test.js` |
| Prompt injection via webhook / untrusted tool output | `tests/security/redteam.test.js` |
| Self-approval by text, voice-like transcript, wrong or replayed nonce | `tests/security/redteam.test.js` |
| Obfuscated/destructive command corpus | `tests/security/redteam.test.js`, `tests/gate.test.js` |
| Path guard (`.env`, `.ssh`, `..`, junction, UNC, ADS) | `tests/security/redteam.test.js`, `tests/gate.test.js` |
| Redaction in memories/timeline/audit and absence from logs | `tests/security/redteam.test.js`, `tests/memory.test.js` |
| Privacy purge, observer silence, blacklisted dictation paste | `tests/security/redteam.test.js`, `native/test_native.py` |
| Memory/persona/routing poisoning | `tests/security/redteam.test.js`, `tests/miner.test.js` |
| Webhook token/size/direct-tool abuse | `tests/security/redteam.test.js` |
| Skills/MCP minimum tier and tamper disable | `tests/security/redteam.test.js`, `tests/skills_mcp.test.js` |

## Environment notes

- No real provider key is required for the automated suite; fakes cover Gemini streaming, custom SSE, dictation transcription and MCP transports.
- The Rust shell cannot be built without `cargo`/`rustc`. The browser UI is the supported fallback, and `release.yml` builds the shell on CI.
- Microphone, global hotkey and UIPI behaviour need a real Windows desktop session.