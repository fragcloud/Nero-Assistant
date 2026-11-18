#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! NERO floating shell (Tauri v2, Windows).
//!
//! The webview loads the local server (`http://127.0.0.1:<port>`) instead of a
//! bundled frontend, so the same UI works from `start-nero.cmd` in a browser.
//! Tray actions talk to the server's token-protected `/internal` channel; the
//! server broadcasts the resulting state to the UI.

use std::env;
use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{Emitter, Manager};
use tauri_plugin_autostart::ManagerExt;

fn nero_home() -> PathBuf {
    if let Ok(home) = env::var("NERO_HOME") {
        if !home.trim().is_empty() {
            return PathBuf::from(home);
        }
    }
    let base = env::var("USERPROFILE")
        .or_else(|_| env::var("HOME"))
        .unwrap_or_default();
    PathBuf::from(base).join(".nero")
}

fn read_json(path: &PathBuf) -> Option<Value> {
    fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
}

/// Port/token come from `~/.nero/runtime.json` (written at boot). Until the
/// first boot, `NERO_PORT` and `config.json` `server.port` are the fallbacks.
/// There is deliberately no numeric port literal in this shell.
fn runtime_endpoint() -> Option<(u16, String)> {
    if let Some(runtime) = read_json(&nero_home().join("runtime.json")) {
        if let Some(port) = runtime.get("port").and_then(Value::as_u64) {
            let token = runtime
                .get("internal_token")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            return Some((port as u16, token));
        }
    }

    let port = env::var("NERO_PORT")
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .or_else(|| {
            read_json(&nero_home().join("config.json"))
                .and_then(|config| config.get("server").and_then(|server| server.get("port")).cloned())
                .and_then(|v| v.as_u64())
                .map(|value| value as u16)
        })?;
    Some((port, String::new()))
}

fn send_tray_command(command: &str, value: Option<bool>) {
    let Some((port, token)) = runtime_endpoint() else {
        return;
    };
    let url = format!("ws://127.0.0.1:{port}/internal?token={token}");
    let mut payload = json!({ "type": "tray_command", "command": command });
    if let Some(value) = value {
        payload["value"] = json!(value);
    }
    if let Ok((mut socket, _response)) = tungstenite::connect(url.as_str()) {
        let _ = socket.send(tungstenite::Message::Text(payload.to_string()));
        // Best-effort read so the server has processed the command before drop.
        let _ = socket.read();
        let _ = socket.close(None);
    }
}

#[tauri::command]
fn nero_resize(window: tauri::Window, width: f64, height: f64) -> Result<(), String> {
    window
        .set_size(tauri::LogicalSize::new(width.max(64.0), height.max(64.0)))
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn nero_start_drag(window: tauri::Window) -> Result<(), String> {
    window.start_dragging().map_err(|error| error.to_string())
}

#[tauri::command]
fn nero_open_settings(app: tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
    }
    let _ = app.emit("nero://open-settings", ());
}

#[tauri::command]
fn nero_quit(app: tauri::AppHandle) {
    send_tray_command("quit", None);
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(450));
        handle.exit(0);
    });
}

fn build_tray(app: &mut tauri::App) -> tauri::Result<()> {
    let show_hide = MenuItem::with_id(app, "show_hide", "Show / Hide", true, None::<&str>)?;
    let mute = MenuItem::with_id(app, "mute", "Mute Mic", true, None::<&str>)?;
    let silent = MenuItem::with_id(app, "silent", "Silent Companion Mode", true, None::<&str>)?;
    let settings = MenuItem::with_id(app, "settings", "Open Settings", true, None::<&str>)?;
    let startup = MenuItem::with_id(app, "startup", "Run on Startup", true, None::<&str>)?;
    let emergency = MenuItem::with_id(app, "emergency", "Emergency Stop", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let first = PredefinedMenuItem::separator(app)?;
    let second = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(
        app,
        &[
            &show_hide,
            &mute,
            &silent,
            &first,
            &settings,
            &startup,
            &second,
            &emergency,
            &quit,
        ],
    )?;

    let mut builder = TrayIconBuilder::new()
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("NERO — personal AI assistant")
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show_hide" => {
                if let Some(window) = app.get_webview_window("main") {
                    if window.is_visible().unwrap_or(false) {
                        let _ = window.hide();
                    } else {
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                }
            }
            "mute" => send_tray_command("set_mute", None),
            "silent" => send_tray_command("toggle_silent_mode", None),
            "emergency" => send_tray_command("emergency_stop", None),
            "settings" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
                let _ = app.emit("nero://open-settings", ());
            }
            "startup" => {
                let manager = app.autolaunch();
                let _ = match manager.is_enabled() {
                    Ok(true) => manager.disable(),
                    _ => manager.enable(),
                };
            }
            "quit" => {
                send_tray_command("quit", None);
                let handle = app.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(450));
                    handle.exit(0);
                });
            }
            _ => {}
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

fn create_main_window(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let Some((port, _token)) = runtime_endpoint() else {
        return Err("NERO runtime.json/config.json is missing the server port. Start the server first.".into());
    };
    let url = format!("http://127.0.0.1:{port}")
        .parse()
        .expect("valid local NERO URL");

    let window = tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::External(url))
        .title("NERO")
        .inner_size(112.0, 112.0)
        .transparent(true)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .shadow(false)
        .visible(true)
        .build()?;

    // Bottom-right of the primary monitor, in logical pixels (DPI-safe).
    if let Ok(Some(monitor)) = window.current_monitor() {
        let scale = monitor.scale_factor();
        let width = monitor.size().width as f64 / scale;
        let height = monitor.size().height as f64 / scale;
        let _ = window.set_position(tauri::LogicalPosition::new(width - 128.0, height - 128.0));
    }

    Ok(())
}

fn main() {
    tauri::Builder::default()
        // Single-instance must be registered before other plugins.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .setup(|app| {
            create_main_window(app)?;
            build_tray(app)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            nero_resize,
            nero_start_drag,
            nero_open_settings,
            nero_quit
        ])
        .run(tauri::generate_context!())
        .expect("error while running NERO");
}
