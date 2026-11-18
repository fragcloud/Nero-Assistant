# Contributing to NERO

NERO is Windows-only. Changes must keep the local server loopback-only, keep every tool call behind the permission gate, and keep personal data out of the repository.

## Development setup

```bat
git clone https://github.com/fragcloud/Nero-Assistant.git
cd Nero-Assistant
npm ci
node scripts/setup.js --skip-ui
```

`setup.js --skip-ui` seeds `%USERPROFILE%\.nero\`, installs npm and Python dependencies, and skips the prebuilt shell download. Use `--skip-python` if you only work on Node code.

Node 22 or 24 LTS is required. The Python helper is optional for Node-only work, but the full test suite spawns it when `.venv\Scripts\python.exe` exists.

## Running the checks

```bat
node scripts/check.js       :: node --check on every JS/MJS file
node --test                 :: Node test suite (unit + integration)
node scripts/secret-scan.js :: no keys, tokens or absolute home paths
```

Python helper:

```bat
.venv\Scripts\python.exe -m compileall -q native
.venv\Scripts\python.exe -m unittest discover -s native -t native -v
```

All four must pass before a pull request. Integration tests use temporary `NERO_HOME` directories and fake transports; they never need a real API key.

## Repository map

```text
server/      Node server: gate, tools, memory, Live, brain, observer, miner, triggers, skills, MCP
native/      Python helper: hotkeys, foreground window, screen capture, dictation paste
public/      Floating UI (ES modules, AudioWorklet, Markdown renderer)
src-tauri/   Tauri v2 shell and tray
scripts/     setup, dev client, syntax check, secret scan, version bump, UI fetch
tests/       node:test suites (tests/security and tests/e2e for the red-team/integration passes)
```

## Contracts you must not break

- **Tool declarations.** Register through `registry.registerTool({ name, description, parameters, readOnly, untrustedOutput, tier, handler })`. `tier` may inspect arguments. The gate may raise a tier, never lower it. Use `untrustedOutput: true` for anything that returns outside content, and wrap it with `wrapUntrusted`.
- **Approvals.** Never resolve a confirmation outside `gate.resolveConfirmation()` and the `/ws` `confirm_response` handler. Model text, voice, tool arguments and webhooks are not approvals.
- **Redaction.** Any new persistence path (memory, timeline, audit, activity) must pass text through `security.redactSensitive()` first.
- **WebSocket frames.** Events are validated by `server/events.js`; add the schema there before emitting. Binary frames use `[4-byte BE header length][JSON header][payload]`.
- **Config.** New settings need a default in `nero.config.example.json` (and `knowledge.js`), range/enum validation, and no secrets. Never hardcode model IDs, ports or user paths.
- **Migrations.** `server/db.js` migrations are append-only once released; never edit a shipped migration.
- **Windows.** Shell out through `shell: false` and resolved binaries. PowerShell/CMD interpolation is a security bug.

## Adding a local skill

A skill is a folder under `%USERPROFILE%\.nero\skills\<name>\` with `skill.json` and an entry file. See README for the minimal schema.

Rules:

- Skills are disabled until the user enables them and are pinned by a recursive SHA-256 hash. Editing the folder disables the skill.
- Minimum tier is R2. Request `shell` or filesystem-write capabilities only if the skill genuinely needs them; those are forced to R3.
- The entry module runs in a forked child with a scrubbed environment. Do not assume access to `GEMINI_API_KEY_*`.
- Return JSON-serializable data. Output is untrusted to the model.

## Connecting an MCP server

NERO speaks standard JSON-RPC 2.0 over `stdio`, `http` and `sse`. Add servers through Settings → Skills & MCP or `POST /api/mcp`:

```json
{
  "name": "workspace",
  "transport": "stdio",
  "command_or_url": "node",
  "args_json": ["server.js"],
  "env_keys_json": ["MCP_WORKSPACE_TOKEN"]
}
```

- Secrets are referenced by env key name and stored in `%USERPROFILE%\.nero\.env`; never inline them in `args_json`.
- Tools register as `mcp:<server>:<tool>` at minimum R2, R3 when destructive or tainted.
- stdio servers are tracked child processes and are killed by Emergency Stop and Quit.

## Session workflow

Work is split into sessions documented in `PROGRESS.md`. Each session:

1. Reads `INTERFACES.md` (contracts) and `PROGRESS.md` (state) before touching code.
2. Stays inside its scope. Out-of-scope work becomes a `TODO(session-N)` stub and a note in `PROGRESS.md`.
3. Ends with `node scripts/check.js`, `node --test`, the Python tests when `native/` changed, an updated `PROGRESS.md`, and a commit such as `feat(session-5): …`.
4. Logs deviations from `INTERFACES.md` in `PROGRESS.md`. Changing a contract silently is not acceptable.

## Pull request checklist

- [ ] Scope is limited to one concern; unrelated files are untouched.
- [ ] `node scripts/check.js`, `node --test`, Python tests and `node scripts/secret-scan.js` pass.
- [ ] New security-relevant behavior has a test under `tests/` (red-team cases under `tests/security/`).
- [ ] No secrets, real keys, personal data or absolute user paths in code, tests, fixtures or docs.
- [ ] Docs updated when behavior, config or setup changes.
- [ ] `CHANGELOG.md` updated for user-visible changes.

## Release process

1. `node scripts/bump-version.js X.Y.Z` updates `package.json`, the UI pin, `tauri.conf.json` and `Cargo.toml`.
2. Add a `CHANGELOG.md` entry and commit.
3. Tag `vX.Y.Z` and push the tag. `.github/workflows/release.yml` runs the tests, builds `nero-ui.exe`, writes `SHA256SUMS`, and publishes both.
4. The tag must equal `v` + `package.json` version; the workflow fails otherwise.
5. Optional: sign `nero-ui.exe` before staging. Unsigned is the default and must be documented in the release notes.

## License

By contributing you agree that your contribution is licensed under the MIT License (see `LICENSE`).