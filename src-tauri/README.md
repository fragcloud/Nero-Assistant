# NERO Tauri shell

Windows-only Tauri v2 wrapper around the local UI at `http://127.0.0.1:<port>`.

## Build

Prerequisites: Rust (MSVC toolchain), Visual Studio Build Tools (C++ workload),
WebView2 runtime (installed by Windows 11 and most Windows 10 systems), and
Node.js 22–24 for the server.

```cmd
npm ci
npm run icons
cargo install tauri-cli --version "^2" --locked
cd src-tauri
cargo check
cargo tauri build
```

Copy or rename the produced executable to `bin\nero-ui.exe` if you use
`launcher\start-nero.cmd`. Unsigned builds trigger SmartScreen; release signing
is handled in Session 5.

## Behaviour

- The window is created at runtime after reading `~/.nero/runtime.json`
  (`port` + `internal_token`). If the file is missing the shell falls back to
  `NERO_PORT`, then `config.json` `server.port`, then `4817`.
- The webview loads the remote localhost origin. The capability in
  `capabilities/default.json` is scoped to `http://127.0.0.1:*` /
  `http://localhost:*` and grants only the app commands declared in
  `permissions/nero.toml` plus `core:window:allow-start-dragging`.
- Tray items connect to `/internal?token=...` and send
  `{ "type": "tray_command", "command": ... }`; the Node server emits the
  normal `INTERFACES.md` §2 events to the UI.
- Quit asks the Node server to shut down (which tree-kills Python, browser,
  skills and MCP children), then exits the shell.
