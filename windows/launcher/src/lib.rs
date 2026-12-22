// Keep the shims independent of the versioned service. Each invocation resolves
// the current installation without changing the caller's working directory.
use std::{env, fs, io, path::Path, process::Command};

fn command(bin: &Path, version: &str, cli: bool) -> io::Result<Command> {
    let version = version.trim();
    let mut parts = version.split('.');
    let valid = (0..3).all(|_| {
        parts
            .next()
            .is_some_and(|part| part.parse::<u16>().is_ok_and(|n| n.to_string() == part))
    });
    if !valid || parts.next().is_some() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid cmux-win installation version",
        ));
    }
    let root = bin
        .parent()
        .ok_or_else(|| io::Error::other("Missing install directory"))?;
    let mut child = Command::new(root.join(version).join("cmux-win.exe"));
    if cli {
        child.arg("cli");
    }
    Ok(child)
}

pub fn run(desktop: bool) -> io::Result<i32> {
    let exe = env::current_exe()?;
    let bin = exe
        .parent()
        .ok_or_else(|| io::Error::other("Missing bin directory"))?;
    let version = fs::read_to_string(bin.join("current.txt"))?;
    let cli = exe
        .file_name()
        .is_some_and(|name| name.eq_ignore_ascii_case("cmux.exe"));
    let mut child = command(bin, &version, cli)?;
    child.args(env::args_os().skip(1));
    if desktop {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            child.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        child.spawn()?;
        Ok(0)
    } else {
        Ok(child.status()?.code().unwrap_or(1))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn launchers_select_the_versioned_service_and_cli() {
        let bin = Path::new("Program Files").join("cmux-win").join("bin");
        for cli in [true, false] {
            let child = command(&bin, "1.10.0\r\n", cli).unwrap();
            assert_eq!(
                child.get_program(),
                bin.parent().unwrap().join("1.10.0").join("cmux-win.exe")
            );
            assert_eq!(
                child.get_args().collect::<Vec<_>>(),
                if cli { vec!["cli"] } else { vec![] }
            );
            assert!(child.get_current_dir().is_none());
        }
    }

    #[test]
    fn rejects_invalid_pointers_before_launch() {
        for version in [
            "",
            "1.2",
            "1.2.3.4",
            "1.02.0",
            "../1.2.3",
            "+1.2.3",
            "1.0.65536",
            "1.0.0\n1.0.1",
        ] {
            assert!(
                command(Path::new("root/bin"), version, false).is_err(),
                "{version}"
            );
        }
    }
}
