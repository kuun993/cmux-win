//! One helper per terminal. stdin starts with a length-prefixed JSON launch
//! request. Subsequent frames contain raw input or a resize (zero length,
//! then rows and columns). stdout is the child PID followed by raw PTY bytes.
//! All integers are big endian. The process exit code carries the child status.
use anyhow::{ensure, Result};
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use std::io::{self, Read, Write};
use std::path::Path;
use std::sync::{mpsc, Arc, Mutex};
use std::thread;

#[cfg(windows)]
mod windows;

fn size(rows: u16, cols: u16) -> Result<PtySize> {
    ensure!(
        (1..=32767).contains(&rows) && (1..=32767).contains(&cols),
        "invalid size"
    );
    Ok(PtySize {
        rows,
        cols,
        ..PtySize::default()
    })
}

fn word(input: &mut impl Read) -> io::Result<u32> {
    let mut bytes = [0; 4];
    input.read_exact(&mut bytes)?;
    Ok(u32::from_be_bytes(bytes))
}

// Keep resizes in input order. Never retry keystrokes or close the shell on
// a transient ConPTY error while its window is being created or restored.
fn resize_with_retry(mut apply: impl FnMut() -> Result<()>) -> Result<()> {
    for delay in [10, 30] {
        if apply().is_ok() {
            return Ok(());
        }
        thread::sleep(std::time::Duration::from_millis(delay));
    }
    apply()
}

fn input_loop(
    master: &Mutex<Option<Box<dyn MasterPty + Send>>>,
    writer: &Mutex<impl Write>,
) -> Result<()> {
    let mut input = io::stdin().lock();
    loop {
        let length = word(&mut input)?;
        if length == 0 {
            let dimensions = word(&mut input)?;
            let rows = (dimensions >> 16) as u16;
            let cols = dimensions as u16;
            let grid = size(rows, cols)?;
            if resize_with_retry(|| match master.lock().unwrap().as_ref() {
                Some(pty) => pty.resize(grid),
                None => Ok(()),
            })
            .is_err()
            {
                // Diagnostic byte on the helper channel, never in PTY output.
                let _ = io::stderr().write_all(&[2]);
            }
        } else {
            // Stream large pastes through a fixed-size buffer.
            let mut writer = writer.lock().unwrap();
            let copied = io::copy(&mut input.by_ref().take(length.into()), &mut *writer)?;
            ensure!(copied == u64::from(length), "short input");
            writer.flush()?;
        }
    }
}

// portable-pty enables ConPTY cursor inheritance. Answer its initial query
// before a UI attaches. Forward any other bytes, including later app queries.
fn cursor_handshake(reader: &mut impl Read, writer: &Mutex<impl Write>) -> io::Result<Vec<u8>> {
    let mut prefix = Vec::new();
    for expected in b"\x1b[6n" {
        let mut byte = [0];
        if reader.read(&mut byte)? == 0 {
            return Ok(prefix);
        }
        prefix.push(byte[0]);
        if byte[0] != *expected {
            return Ok(prefix);
        }
    }
    writer.lock().unwrap().write_all(b"\x1b[1;1R")?;
    Ok(Vec::new())
}

fn relay(mut reader: impl Read) -> io::Result<()> {
    let mut stdout = io::stdout().lock();
    let mut buf = [0; 16384];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            return Ok(());
        }
        stdout.write_all(&buf[..n])?;
        stdout.flush()?;
    }
}

fn run() -> Result<u32> {
    let length = word(&mut io::stdin())? as usize;
    ensure!(length <= 1024 * 1024, "oversized launch request");
    let mut launch = vec![0; length];
    io::stdin().read_exact(&mut launch)?;
    let (argv, cwd, rows, cols, _parent_pid): (Vec<String>, String, u16, u16, u32) =
        serde_json::from_slice(&launch)?;
    ensure!(
        !argv.is_empty() && !argv[0].is_empty() && Path::new(&cwd).is_dir(),
        "invalid launch"
    );
    #[cfg(windows)]
    let job = windows::supervise(_parent_pid)?;

    let track_shell = std::env::var_os("CMUX_WIN_TRACK_SHELL").is_some();
    let mut command = CommandBuilder::new(&argv[0]);
    command.args(&argv[1..]);
    command.cwd(cwd);
    // Preserve the supplied environment, including PATH overrides, instead
    // of merging in machine and user registry values on Windows.
    command.env_clear();
    for (key, value) in std::env::vars_os() {
        if key != "CMUX_WIN_TRACK_SHELL" {
            command.env(key, value);
        }
    }

    let pair = native_pty_system().openpty(size(rows, cols)?)?;
    let mut reader = pair.master.try_clone_reader()?;
    let writer = Arc::new(Mutex::new(pair.master.take_writer()?));
    let cursor_writer = Arc::clone(&writer);
    let (started, ready) = mpsc::channel();
    let output = thread::spawn(move || -> Result<()> {
        // Service cursor requests even if CreateProcess is still waiting.
        let prefix = if cfg!(windows) {
            cursor_handshake(&mut reader, &cursor_writer)?
        } else {
            Vec::new()
        };
        drop(cursor_writer);
        // Never mix PTY bytes with the startup acknowledgement.
        ready.recv()?;
        relay(prefix.as_slice().chain(reader))?;
        Ok(())
    });

    // Count the helper and any ConPTY infrastructure before starting the shell.
    #[cfg(windows)]
    let baseline = windows::active_count(job).map(|n| n + 1);
    let mut child = pair.slave.spawn_command(command)?;
    drop(pair.slave);
    let pid = child.process_id().unwrap_or_default();
    let master = Arc::new(Mutex::new(Some(pair.master)));
    if track_shell && pid != 0 {
        #[cfg(windows)]
        if let Some(baseline) = baseline {
            watch_shell(move || windows::active_count(job).map(|count| count > baseline));
        }
        #[cfg(unix)]
        {
            let pty = Arc::clone(&master);
            watch_shell(move || {
                let foreground = pty.lock().ok()?.as_ref()?.process_group_leader()?;
                Some(foreground as u32 != pid)
            });
        }
    }
    let resize = Arc::clone(&master);
    let mut killer = child.clone_killer();
    thread::spawn(move || {
        // EOF or a broken request means the service has closed this terminal.
        let _ = input_loop(&resize, &writer);
        let _ = killer.kill();
    });

    let mut stdout = io::stdout();
    if stdout
        .write_all(&pid.to_be_bytes())
        .and_then(|_| stdout.flush())
        .is_err()
    {
        let _ = child.kill();
    }
    let _ = started.send(());
    let status = child.wait()?;
    // ClosePseudoConsole can wait for buffered output to drain. Keep the
    // reader running until closure and publish the status after the last byte.
    drop(master.lock().unwrap().take());
    let _ = output.join();
    Ok(status.exit_code())
}

// stderr belongs to the helper. The shell's stderr travels through the PTY.
// Debounce short-lived prompt helpers and report only edges to the service.
fn watch_shell(sample: impl Fn() -> Option<bool> + Send + 'static) {
    let _ = thread::Builder::new()
        .name("shell-activity".into())
        .spawn(move || {
            let mut reported = false;
            let mut previous = None;
            loop {
                thread::sleep(std::time::Duration::from_millis(250));
                let active = sample();
                if active == Some(!reported) && previous == active {
                    reported = !reported;
                    if io::stderr().write_all(&[u8::from(reported)]).is_err() {
                        break;
                    }
                }
                previous = active;
            }
        });
}

fn main() {
    // Some library errors include the full command. Never log launch data.
    std::process::exit(run().unwrap_or(1) as i32);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resizes_retry_transient_failures_only() {
        for (fails, expected) in [(0, 1), (1, 2), (3, 3)] {
            let mut attempts = 0;
            let result = resize_with_retry(|| {
                attempts += 1;
                ensure!(attempts > fails, "busy");
                Ok(())
            });
            assert_eq!(result.is_ok(), fails < 3);
            assert_eq!(attempts, expected);
        }
    }

    #[test]
    fn cursor_query_is_answered_once_without_eating_application_output() {
        let writer = Mutex::new(Vec::new());
        let mut query = &b"\x1b[6nhello\x1b[6n"[..];
        assert!(cursor_handshake(&mut query, &writer).unwrap().is_empty());
        assert_eq!(writer.into_inner().unwrap(), b"\x1b[1;1R");
        assert_eq!(query, b"hello\x1b[6n");
    }

    #[test]
    fn preserves_partial_or_unrelated_escape_sequences() {
        for source in [b"\x1b[".as_slice(), b"\x1b[64;1H", b"ready"] {
            let writer = Mutex::new(Vec::new());
            let mut remaining = source;
            let mut prefix = cursor_handshake(&mut remaining, &writer).unwrap();
            prefix.extend_from_slice(remaining);
            assert_eq!(prefix, source);
            assert!(writer.into_inner().unwrap().is_empty());
        }
    }
}
