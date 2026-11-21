# Bug evidence and verification

For the focused post-install server and `nero-ui.exe` audit, see [NERO server and desktop UI runtime QA](RUNTIME_QA.md). It contains 28 confirmed runtime findings, reproduction evidence, and fix status; installer findings are excluded from that count.

## Private release asset returned 404

The installer previously downloaded `nero-ui.exe` and `SHA256SUMS` from the public browser release URL. The repository is private, so an unauthenticated request receives GitHub's 404 page even though release `v3.1.0` and both assets exist.

![GitHub 404 before the fix](private-release-404-before-fix.png)

The installer now resolves the tagged release through the authenticated GitHub API, downloads both API asset URLs with the same credential, and still verifies SHA-256 before replacing the executable. It first checks `GH_TOKEN`/`GITHUB_TOKEN`, then non-interactively asks the configured Git credential helper. No credential is logged or written to the repository.

## Running after the fixes

The screenshot below was captured from the live local server after a clean Node 22 setup. The health endpoint returned `ok: true`, the native helper connected, and the installed `nero-ui.exe` process was running. Onboarding is expected until the user supplies a Gemini API key.

![Nero running after the fixes](nero-running-after-fix.png)

## Persisted conversation disappeared after reload

Live testing with a real Gemini key exposed another mismatch: the backend timeline still contained the user and assistant turns after a reload, but the conversation drawer rendered empty. That also made the existing Rewind action unavailable until a new turn was sent.

The server now exposes a session-protected, bounded recent-timeline endpoint. The UI hydrates at most 50 redacted turns during boot and restores Rewind for persisted user turns. The screenshot below was captured after restarting the server; the earlier `NERO_OK` exchange is visible again.

![Timeline restored after the fix](timeline-restored-after-fix.png)

## New Gemini authorization keys bypassed runtime redaction

Google AI Studio now issues `AQ.` authorization keys as well as legacy `AIza` keys. Live testing found that NERO accepted the new key format, but its runtime scrubber and repository scanner only recognized the legacy format. An `AQ.` key embedded in a memory, window title, tool result, or diagnostic text could therefore be persisted or forwarded without redaction.

Runtime redaction and publish-time scanning now recognize bounded `AQ.` authorization-key shapes. The regression test uses a synthetic key; no user credential is stored in the repository. A live memory create/read/delete check confirmed the value was replaced with `[REDACTED:GEMINI_AUTH_KEY]` before persistence.

## Other reproduced defects fixed in this branch

| Area | Failure | Fix |
| --- | --- | --- |
| Clean setup | `dotenv` was loaded before `npm ci`, so a fresh checkout could fail before installing dependencies. | Bootstrap only uses Node built-ins until dependency installation completes. |
| Node 22 install | `better-sqlite3` attempted a local native build and required Visual Studio C++ Build Tools. | Preserve the package's bundled prebuild metadata and test clean `npm ci` on Node 22 LTS. |
| Reinstall | A partial `node_modules` directory could be treated as a complete installation. | Use deterministic `npm ci` whenever the lockfile is present. |
| Configuration | One invalid field could invalidate the complete configuration, and unknown secret-like fields could persist. | Repair known fields individually, preserve safe custom fields, and reject/remove secret-like config keys. |
| Settings side effects | A failed native hot-apply could leave the saved config changed. | Roll the config back atomically when a required side effect fails. |
| Server restart | An open UI kept the old session token and produced repeated unauthorized requests. | Reload once when a protected request reports an invalid session so the new token is injected. |
| Conversation reload | Persisted timeline turns disappeared from the drawer after reload, also hiding Rewind. | Fetch a bounded protected timeline during boot and render the saved turns chronologically. |
| Gemini auth-key privacy | New `AQ.` Gemini authorization keys bypassed redaction used before persistence and cloud context. | Recognize and redact the new bounded key format at runtime and in the repository scanner. |
| Test shutdown | A confirmation timeout kept the Node test process alive. | Allow the timer to be unreferenced after it is scheduled. |

## Verification performed

- JavaScript: 202 tests passed.
- Python native helper: 7 tests passed.
- Syntax check: 62/62 JavaScript files passed.
- Secret scan: 115 publishable files passed.
- Dependency audit: 0 vulnerabilities.
- Windows clean setup: Node 22.21.1, `npm ci` succeeded, private release binary verified.
- Runtime: `/api/health` returned `ok: true`; `nero-ui.exe` and the Node server remained running.
