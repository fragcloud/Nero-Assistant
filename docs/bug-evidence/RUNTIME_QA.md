# NERO server and desktop UI runtime QA

Scope: the running Node server and installed `nero-ui.exe` only. Installer and release-download defects are intentionally excluded from this report.

Environment: Windows, Node 22.21.1, local server on loopback, installed NERO desktop shell, and a real Gemini session. Testing covered chat, reconnect, timeline/Rewind, Silent Mode, screen controls, settings, memories, automations, Emergency Stop/Resume, permissions, keyboard navigation, and accessibility.

## Confirmed findings

| # | Severity | Runtime failure | Evidence | Status |
| ---: | --- | --- | --- | --- |
| 1 | High | An already-open desktop UI kept an expired session token after a server restart and repeatedly failed protected requests. | Live restart | Fixed |
| 2 | Medium | Saved conversation turns disappeared after UI reload, which also removed Rewind until another prompt was sent. | Live restart + database/API check | Fixed |
| 3 | High | New Gemini `AQ.` authorization keys were accepted but bypassed runtime redaction before persistence/cloud context. | Live memory create/read/delete with a synthetic key | Fixed |
| 4 | High | One malformed config value could reject the entire runtime configuration instead of repairing only that field. | Runtime config test | Fixed |
| 5 | High | Unknown secret-like fields could be persisted inside normal configuration data. | Runtime settings test | Fixed |
| 6 | High | A failed settings hot-apply could save the new config even though the required native side effect failed. | Failure-injection test | Fixed with atomic rollback |
| 7 | Medium | Opening Settings left keyboard focus on the background Settings button. | Live keyboard test | Fixed |
| 8 | Medium | Tab could escape the Settings dialog and operate background controls. | Live keyboard test | Fixed with focus trap and inert background |
| 9 | Low | Closing a dialog did not reliably restore focus to the control that opened it. | Live keyboard test | Fixed |
| 10 | Medium | Settings navigation had no `tablist`/`tab`/`tabpanel` semantics for assistive technology. | Axe/DOM audit | Fixed |
| 11 | Medium | Settings tabs did not support standard Arrow/Home/End keyboard navigation. | Live keyboard test | Fixed |
| 12 | Medium | Segmented controls and primary actions failed WCAG AA contrast (as low as 2.77:1). | Live axe audit | Fixed; rerun reports zero violations |
| 13 | Medium | One Emergency Stop produced two identical completion notifications because terminal state was emitted twice. | Live click; toast count was 2 | Fixed; one click now produces one notification |
| 14 | High | HTML containing the injected UI session token was cacheable. | Live response-header check | Fixed with `Cache-Control: no-store` |
| 15 | Medium | UI responses lacked CSP, anti-framing, MIME-sniffing, and referrer-policy headers. | Live response-header check | Fixed |
| 16 | Medium | Permission cards were not exposed as modal dialogs to assistive technology. | DOM/accessibility audit | Fixed |
| 17 | High | Keyboard focus escaped a pending permission card into controls behind it. | Live permission flow with taint escalation to R3 | Fixed with modal state and focus trap |
| 18 | Medium | Reusing a confirmation ID removed the old element without cancelling its timer; the old timer could corrupt the new card state and leave an orphan card. | Confirmation lifecycle code path + regression assertion | Fixed |
| 19 | Low | An R3 unlock timeout remained active after its permission card was rejected, expired, or externally resolved. | Confirmation lifecycle code path | Fixed |
| 20 | High | API error text was interpolated into `innerHTML`, allowing server-controlled error content to inject markup into the desktop UI. | DOM sink audit + regression test | Fixed with `textContent` |
| 21 | Medium | Memory Pin/Delete/Activate failures became unhandled promise rejections with no user-visible error. | Forced-failure code path | Fixed with consistent error toast |
| 22 | Medium | Trigger toggle/delete/resume and allow-rule revoke failures had no user-visible error. | Forced-failure code path | Fixed |
| 23 | Medium | Skill toggle and MCP delete failures had no user-visible error. | Forced-failure code path | Fixed |
| 24 | Medium | Silent, Autonomy, Listen, and Screen controls changed visually even when disconnected, leaving the UI out of sync with the server. | Offline control-path test | Fixed; local state changes only after send succeeds |
| 25 | Medium | Chat accepted unbounded text, allowing accidental huge Gemini requests, UI stalls, and unnecessary API cost. | Event-contract test | Fixed at 32,000 characters in both UI and server validation |
| 26 | Medium | Repeated Save clicks could overlap settings writes and native hot-apply side effects. | Concurrency code path + regression assertion | Fixed by disabling Save in flight |
| 27 | Medium | Slow earlier memory-search responses could overwrite newer filters and show stale results. | Async ordering code path + regression assertion | Fixed with request-generation guard |
| 28 | Medium | Opening a second modal while another was active could leave two visible dialogs and lose the correct focus-return target. | Modal lifecycle code path | Fixed by serializing active modals |

## Live permission-flow evidence

The screenshot below is from the installed desktop UI after a real prompt requested a browser action and untrusted page content escalated it to R3. The card is exposed as a modal dialog, the drawer is inert, keyboard focus cycles inside the card, and rejecting it removes the card and returns focus to chat.

![Fixed live permission confirmation flow](runtime-confirmation-fixed.png)

## Verification

- Real Gemini chat and Silent Mode responses succeeded.
- Live screen toggle, memory create/search/delete, Settings save/reload, timeline reload, Rewind, automation CRUD, Emergency Stop, Resume, and R2 reject flow were exercised.
- Live axe rerun: zero accessibility violations; one icon-color contrast item remained manual/incomplete rather than a confirmed failure.
- Browser microphone permission was denied by the test Chrome environment and NERO handled it without crashing. Physical microphone capture therefore remains a manual-device check, not a confirmed NERO defect.
- Automated JavaScript, native Python, syntax, secret-scan, dependency-audit, and full regression results are recorded in the pull request.
