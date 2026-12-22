#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
mod desktop;
#[cfg(any(windows, test))]
mod policy;
#[cfg(windows)]
mod renderer;

#[cfg(windows)]
fn main() {
    let args = std::env::args_os()
        .skip(1)
        .map(|arg| arg.into_string())
        .collect::<Result<Vec<_>, _>>();
    if matches!(args.as_deref(), Ok([arg]) if arg == "--check-renderer") {
        std::process::exit(if renderer::probe().is_ok() { 0 } else { 1 });
    }
    let Some(options) = args.ok().and_then(|args| policy::Options::parse(&args)) else {
        eprintln!("Usage: cmux-desktop-host.exe [--smoke] http://127.0.0.1:PORT/?v=X.Y.Z");
        std::process::exit(2);
    };
    match desktop::run(options) {
        Ok(code) => std::process::exit(code),
        Err(err) => {
            eprintln!("Could not start the desktop: {err}");
            std::process::exit(1);
        }
    }
}

#[cfg(not(windows))]
fn main() {
    eprintln!("cmux-desktop-host requires Windows with WebView2.");
    std::process::exit(1);
}
