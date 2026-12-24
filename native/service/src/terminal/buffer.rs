use bytes::{Buf, Bytes, BytesMut};
use std::collections::VecDeque;

const PAGE: usize = 64 * 1024;

/// Immutable pages can be replayed after releasing the book lock, even as
/// live output evicts them. Only the last, unfinished page needs copying.
pub struct OutputBuffer {
    pages: VecDeque<Bytes>,
    pending: BytesMut,
    start: u64,
    len: usize,
    limit: usize,
    boundary: Boundary,
    modes: ReplayModes,
}

impl OutputBuffer {
    pub fn new(limit: usize) -> Self {
        Self {
            pages: VecDeque::new(),
            pending: BytesMut::new(),
            start: 0,
            len: 0,
            limit,
            boundary: Boundary::Text,
            modes: ReplayModes::default(),
        }
    }

    pub fn start(&self) -> u64 {
        self.start
    }

    pub fn end(&self) -> u64 {
        self.start + self.len as u64
    }

    pub fn len(&self) -> usize {
        self.len
    }

    pub fn replay_modes(&self) -> Vec<u16> {
        self.modes.active.into_iter().filter(|&m| m != 0).collect()
    }

    pub fn replay_modes_off(&self) -> Vec<u16> {
        self.modes
            .inactive
            .into_iter()
            .filter(|&m| m != 0)
            .collect()
    }

    pub fn set_limit(&mut self, limit: usize) {
        self.limit = limit;
        self.trim();
    }

    pub fn push(&mut self, mut data: &[u8]) {
        while !data.is_empty() {
            if self.pending.capacity() == 0 {
                self.pending = BytesMut::with_capacity(PAGE);
            }
            let n = data.len().min(PAGE - self.pending.len());
            self.pending.extend_from_slice(&data[..n]);
            self.len += n;
            data = &data[n..];
            if self.pending.len() == PAGE {
                self.pages
                    .push_back(std::mem::take(&mut self.pending).freeze());
            }
            self.trim();
        }
    }

    fn trim(&mut self) {
        if self.len <= self.limit && self.boundary == Boundary::Text {
            return;
        }
        loop {
            let front = self.pages.front().map_or(&self.pending[..], Bytes::as_ref);
            let n =
                self.boundary
                    .discard(front, self.len.saturating_sub(self.limit), &mut self.modes);
            if n == 0 {
                return;
            }
            if let Some(page) = self.pages.front_mut() {
                page.advance(n);
                if page.is_empty() {
                    self.pages.pop_front();
                }
            } else {
                self.pending.advance(n);
            }
            self.start += n as u64;
            self.len -= n;
        }
    }

    /// Capture only the requested suffix, in transmission order.
    pub fn snapshot(&self, mut tail: usize) -> Vec<Bytes> {
        let mut chunks = Vec::new();
        let n = tail.min(self.pending.len());
        if n != 0 {
            chunks.push(Bytes::copy_from_slice(
                &self.pending[self.pending.len() - n..],
            ));
            tail -= n;
        }
        for page in self.pages.iter().rev() {
            if tail == 0 {
                break;
            }
            let chunk = page.slice(page.len().saturating_sub(tail)..);
            tail -= chunk.len();
            chunks.push(chunk);
        }
        chunks.reverse();
        chunks
    }
}

// Track the state at the *start* of the retained bytes. Applying modes from
// the live end instead would misinterpret earlier screen changes in a replay.
#[derive(Default)]
struct ReplayModes {
    active: [u16; 5],
    // Auto-wrap and cursor visibility default to on, unlike the modes above.
    inactive: [u16; 2],
    params: Vec<u8>,
}

impl ReplayModes {
    fn finish(&mut self, enabled: bool) {
        let Some(params) = self.params.strip_prefix(b"?") else {
            return;
        };
        for field in params.split(|&b| b == b';') {
            let Some(mode) = std::str::from_utf8(field)
                .ok()
                .and_then(|s| s.parse::<u16>().ok())
            else {
                continue;
            };
            let slot = match mode {
                47 | 1047 | 1049 => 0,       // alternate screen
                9 | 1000 | 1002 | 1003 => 1, // mouse tracking
                1006 | 1016 => 2,            // SGR mouse encoding
                2004 => 3,                   // bracketed paste
                1 => 4,                      // application cursor keys
                7 | 25 => {
                    self.inactive[usize::from(mode == 25)] = if enabled { 0 } else { mode };
                    continue;
                }
                _ => continue,
            };
            self.active[slot] = if enabled { mode } else { 0 };
        }
    }
}

#[derive(PartialEq)]
enum Boundary {
    Text,
    Escape,
    Intermediate,
    Csi,
    String,
}

impl Boundary {
    /// Discard through a UTF-8 / VT boundary. A control string can span
    /// pages, or even exceed the buffer limit before its terminator arrives.
    fn discard(&mut self, data: &[u8], minimum: usize, modes: &mut ReplayModes) -> usize {
        use Boundary::*;
        let minimum = minimum.min(data.len());
        let mut i = 0;
        while i < data.len() {
            if *self == Text && i < minimum {
                i += data[i..minimum]
                    .iter()
                    .position(|&b| b == 0x1b)
                    .unwrap_or(minimum - i);
                if i == data.len() {
                    break;
                }
            }
            let byte = data[i];
            if i >= minimum && *self == Text && byte & 0xc0 != 0x80 {
                break;
            }
            *self = match (&*self, byte) {
                (_, 0x18 | 0x1a) => Text,
                (_, 0x1b) => Escape,
                (Escape, b'c') => {
                    modes.active.fill(0);
                    modes.inactive.fill(0);
                    Text
                }
                (Escape, b'[') => {
                    modes.params.clear();
                    Csi
                }
                (Escape, b']' | b'P' | b'_' | b'X' | b'^') => String,
                (Escape | Intermediate, 0x20..=0x2f) => Intermediate,
                (Csi, 0x00..=0x3f) => {
                    if modes.params.len() <= 64 {
                        modes.params.push(byte);
                    }
                    Csi
                }
                (Csi, b'h' | b'l') if modes.params.len() <= 64 => {
                    modes.finish(byte == b'h');
                    Text
                }
                (String, 0x07) => Text,
                (String, _) => String,
                _ => Text,
            };
            i += 1;
        }
        i
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replay_restores_only_modes_before_the_first_retained_byte() {
        let mut buffer = OutputBuffer::new(PAGE * 2);
        let enter = b"\x1b[?1049h\x1b[?1000;1002;1003;1006h\x1b[?2004h";
        let exit = b"\x1b[?1003;1006;1049;2004l";
        buffer.push(&vec![b'.'; PAGE - 4]);
        buffer.push(enter);
        buffer.push(b"screen");
        buffer.push(exit);
        assert!(buffer.replay_modes().is_empty());
        buffer.set_limit(6 + exit.len());
        assert_eq!(buffer.replay_modes(), [1049, 1003, 1006, 2004]);
        assert_eq!(
            buffer.snapshot(buffer.len()).concat(),
            [b"screen".as_slice(), exit].concat()
        );
        let end = buffer.end();
        buffer.push(&vec![b'x'; buffer.len()]);
        assert_eq!(buffer.start(), end);
        assert!(buffer.replay_modes().is_empty());
    }

    #[test]
    fn replay_modes_follow_split_sequences_and_reset_without_copying_control_strings() {
        let mut buffer = OutputBuffer::new(2);
        for &byte in b"\x1b]0;[?1000h\x07\x1b[?1003h\x1b[?1006h\x1b[?9999hXY" {
            buffer.push(&[byte]);
        }
        assert_eq!(buffer.replay_modes(), [1003, 1006]);
        buffer.push(b"\x1bczz");
        assert!(buffer.replay_modes().is_empty());
    }

    #[test]
    fn snapshots_are_chunked_stable_and_bounded_as_the_stream_advances() {
        let mut buffer = OutputBuffer::new(2 * PAGE);
        assert_eq!(buffer.pending.capacity(), 0);
        let input = (0..3 * PAGE + 9)
            .map(|n| b'a' + (n % 26) as u8)
            .collect::<Vec<_>>();
        for chunk in input.chunks(811) {
            buffer.push(chunk);
        }
        let start = input.len() - 2 * PAGE;
        assert_eq!(buffer.start(), start as u64);
        assert_eq!(buffer.end(), input.len() as u64);
        let snapshot = buffer.snapshot(buffer.len());
        assert!(
            snapshot
                .iter()
                .all(|chunk| (1..=PAGE).contains(&chunk.len()))
        );
        assert_eq!(snapshot[0].as_ptr(), buffer.pages.front().unwrap().as_ptr());
        for tail in [0, 1, 9, 10, PAGE, PAGE + 10, usize::MAX] {
            let offset = input.len().saturating_sub(tail).max(start);
            assert_eq!(buffer.snapshot(tail).concat(), input[offset..]);
        }
        let position = buffer.end();
        buffer.set_limit(PAGE);
        buffer.push(b"new data");
        let missed = buffer.end() - position;
        assert_eq!(buffer.snapshot(missed as usize).concat(), b"new data");
        assert_eq!(snapshot.concat(), input[start..]);
    }

    #[test]
    fn eviction_skips_partial_utf8_and_escape_sequences_across_pages() {
        for sequence in [
            "好",
            "😊",
            "\x1b[38;5;196m",
            "\x1b(B",
            "\x1b]0;title\x07",
            "\x1bPdata\x1b\\",
        ] {
            for split in 1..sequence.len() {
                let mut buffer = OutputBuffer::new(2 * PAGE);
                buffer.push(&vec![b'.'; PAGE - split]);
                buffer.push(sequence.as_bytes());
                buffer.push(b"ok");
                let end = buffer.end();
                buffer.set_limit(sequence.len() - split + 2);
                assert_eq!(
                    buffer.snapshot(buffer.len()).concat(),
                    b"ok",
                    "{sequence:?} at {split}"
                );
                assert_eq!(buffer.start(), end - 2);
                assert_eq!(buffer.end(), end);
            }
        }
    }

    #[test]
    fn oversized_escape_strings_resume_only_after_the_terminator() {
        let mut buffer = OutputBuffer::new(8);
        buffer.push(b"\x1b]0;0123456789");
        assert_eq!(buffer.len(), 0);
        buffer.push(b"more\x1b");
        buffer.push(b"\\ready");
        assert_eq!(buffer.snapshot(8).concat(), b"ready");
        assert_eq!(buffer.end(), 25);
    }
}
