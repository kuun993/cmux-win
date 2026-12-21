#![cfg_attr(windows, windows_subsystem = "windows")]

fn main() -> std::io::Result<()> {
    cmux_launcher::run(true).map(|_| ())
}
