fn main() {
    if std::env::var_os("CARGO_CFG_WINDOWS").is_some() {
        // Layered child windows need an OS compatibility declaration.
        let windows =
            tauri_build::WindowsAttributes::new().app_manifest(include_str!("app.manifest"));
        tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(windows))
            .expect("build the Windows desktop host");
    }
}
