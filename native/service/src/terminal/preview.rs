//! Check local listeners once per maintenance tick, without connecting to
//! addresses printed by an untrusted program or requesting any URL.
use super::*;
use std::collections::HashSet;

impl Term {
    fn local_preview(&self) -> bool {
        matches!(s(&self.spec, "kind"), "shell" | "custom" | "task")
    }

    pub(super) fn preview_urls(&self) -> &[String] {
        if !self.alive() || self.spec["kind"] == "jupyter" {
            &[]
        } else if self.local_preview() {
            &self.live_urls
        } else {
            &self.urls
        }
    }
}

pub async fn refresh_previews(app: &App) {
    let needs_check = |t: &Term| t.alive() && t.local_preview() && !t.urls.is_empty();
    if !app.book.lock().await.terms.values().any(needs_check) {
        return;
    }
    let Ok(mut ports) = tokio::task::spawn_blocking(listeners).await else {
        return;
    };
    ports.remove(&app.remote.port());
    ports.remove(&app.remote.proxy_port());
    let mut book = app.book.lock().await;
    for term in book.terms.values_mut().filter(|t| needs_check(t)) {
        let live: Vec<_> = term
            .urls
            .iter()
            .filter(|candidate| {
                url::Url::parse(candidate)
                    .ok()
                    .and_then(|u| u.port_or_known_default())
                    .is_some_and(|port| ports.contains(&port))
            })
            .cloned()
            .collect();
        if term.live_urls != live {
            term.live_urls = live;
            app.emit(json!({"type":"terminal","terminal":term.meta()}));
        }
    }
}

#[cfg(windows)]
fn listeners() -> HashSet<u16> {
    use std::mem::{offset_of, size_of};
    use windows_sys::Win32::{
        Foundation::ERROR_INSUFFICIENT_BUFFER,
        NetworkManagement::IpHelper::*,
        Networking::WinSock::{AF_INET, AF_INET6},
    };
    let mut ports = HashSet::new();
    for family in [AF_INET, AF_INET6] {
        // Both tables consist of DWORD-aligned rows. Read only the local
        // address and port via the offsets from the Windows SDK bindings.
        let (start, stride, addr, port) = if family == AF_INET {
            (
                offset_of!(MIB_TCPTABLE_OWNER_PID, table),
                size_of::<MIB_TCPROW_OWNER_PID>(),
                offset_of!(MIB_TCPROW_OWNER_PID, dwLocalAddr),
                offset_of!(MIB_TCPROW_OWNER_PID, dwLocalPort),
            )
        } else {
            (
                offset_of!(MIB_TCP6TABLE_OWNER_PID, table),
                size_of::<MIB_TCP6ROW_OWNER_PID>(),
                offset_of!(MIB_TCP6ROW_OWNER_PID, ucLocalAddr),
                offset_of!(MIB_TCP6ROW_OWNER_PID, dwLocalPort),
            )
        };
        let mut table = vec![0u32; 1024];
        for _ in 0..3 {
            let mut bytes = (table.len() * 4) as u32;
            // SAFETY: the buffer is DWORD aligned and writable for exactly
            // the supplied length. Windows retains neither pointer.
            let status = unsafe {
                GetExtendedTcpTable(
                    table.as_mut_ptr().cast(),
                    &mut bytes,
                    0,
                    family.into(),
                    TCP_TABLE_OWNER_PID_LISTENER,
                    0,
                )
            };
            if status == ERROR_INSUFFICIENT_BUFFER && bytes <= 16 * 1024 * 1024 {
                table.resize((bytes as usize).div_ceil(4), 0);
                continue;
            }
            if status != 0 {
                break;
            }
            for row in table[start / 4..]
                .chunks_exact(stride / 4)
                .take(table[0] as usize)
            {
                let local = if family == AF_INET {
                    matches!(row[addr / 4].to_ne_bytes(), [0, 0, 0, 0] | [127, 0, 0, 1])
                } else {
                    let ip = &row[addr / 4..addr / 4 + 4];
                    ip[..3] == [0; 3] && matches!(ip[3].to_be(), 0 | 1)
                };
                if local {
                    ports.insert(u16::from_be(row[port / 4] as u16));
                }
            }
            break;
        }
    }
    ports
}

#[cfg(all(test, any(windows, target_os = "linux")))]
#[test]
fn local_preview_detects_a_loopback_listener_without_connecting() {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    listener.set_nonblocking(true).unwrap();
    let port = listener.local_addr().unwrap().port();
    assert!(listeners().contains(&port));
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
}

#[cfg(not(windows))]
fn listeners() -> HashSet<u16> {
    let mut ports = HashSet::new();
    for path in ["/proc/net/tcp", "/proc/net/tcp6"] {
        let Ok(table) = fs::read_to_string(path) else {
            continue;
        };
        for line in table.lines().skip(1) {
            let mut columns = line.split_whitespace();
            let Some((address, port)) = columns.nth(1).and_then(|s| s.split_once(':')) else {
                continue;
            };
            if columns.nth(1) == Some("0A")
                && matches!(
                    address,
                    "00000000"
                        | "0100007F"
                        | "00000000000000000000000000000000"
                        | "00000000000000000000000001000000"
                )
                && let Ok(port) = u16::from_str_radix(port, 16)
            {
                ports.insert(port);
            }
        }
    }
    ports
}
