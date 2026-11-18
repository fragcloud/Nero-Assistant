fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "nero_resize",
                "nero_start_drag",
                "nero_open_settings",
                "nero_quit",
            ]),
        ),
    )
    .expect("failed to run tauri-build");
}
