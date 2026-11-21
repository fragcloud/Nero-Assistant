# Bug evidence and verification

## Private release asset returned 404

The installer previously downloaded `nero-ui.exe` and `SHA256SUMS` from the public browser release URL. The repository is private, so an unauthenticated request receives GitHub's 404 page even though release `v3.1.0` and both assets exist.

![GitHub 404 before the fix](private-release-404-before-fix.png)

The installer now resolves the tagged release through the authenticated GitHub API, downloads both API asset URLs with the same credential, and still verifies SHA-256 before replacing the executable. It first checks `GH_TOKEN`/`GITHUB_TOKEN`, then non-interactively asks the configured Git credential helper. No credential is logged or written to the repository.

## Running after the fixes

The screenshot below was captured from the live local server after a clean Node 22 setup. The health endpoint returned `ok: true`, the native helper connected, and the installed `nero-ui.exe` process was running. Onboarding is expected until the user supplies a Gemini API key.

![Nero running after the fixes](nero-running-after-fix.png)

## Other reproduced defects fixed in this branch

| Area | Failure | Fix |
| --- | --- | --- |
| Clean setup | `dotenv` was loaded before `npm ci`, so a fresh checkout could fail before installing dependencies. | Bootstrap only uses Node built-ins until dependency installation completes. |
| Node 22 install | `better-sqlite3` attempted a local native build and required Visual Studio C++ Build Tools. | Preserve the package's bundled prebuild metadata and test clean `npm ci` on Node 22 LTS. |
| Reinstall | A partial `node_modules` directory could be treated as a complete installation. | Use deterministic `npm ci` whenever the lockfile is present. |
| Configuration | One invalid field could invalidate the complete configuration, and unknown secret-like fields could persist. | Repair known fields individually, preserve safe custom fields, and reject/remove secret-like config keys. |
| Settings side effects | A failed native hot-apply could leave the saved config changed. | Roll the config back atomically when a required side effect fails. |
| Server restart | An open UI kept the old session token and produced repeated unauthorized requests. | Reload once when a protected request reports an invalid session so the new token is injected. |
| Test shutdown | A confirmation timeout kept the Node test process alive. | Allow the timer to be unreferenced after it is scheduled. |

## Verification performed

- JavaScript: 194 tests passed.
- Python native helper: 7 tests passed.
- Syntax check: 61/61 JavaScript files passed.
- Secret scan: 103 publishable files passed.
- Dependency audit: 0 vulnerabilities.
- Windows clean setup: Node 22.21.1, `npm ci` succeeded, private release binary verified.
- Runtime: `/api/health` returned `ok: true`; `nero-ui.exe` and the Node server remained running.
