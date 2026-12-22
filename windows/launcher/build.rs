fn main() {
    #[cfg(windows)]
    {
        println!("cargo:rerun-if-changed=../../cmux-win.ico");
        tauri_winres::WindowsResource::new()
            .set_icon("../../cmux-win.ico")
            .compile()
            .expect("Could not embed the launcher icon");
    }
}
