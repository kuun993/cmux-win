// Codex paints a user turn with explicit foreground/background pairs, including
// a fixed grey fallback if it couldn't query the terminal colors at startup.
// Use the same indexed colors in xterm and WT so scrollback can be recolored
// without clearing the screen or replaying output on a theme change.
const pairs = [
  // Body, attachment, background. Each row is one observed Codex palette.
  ['2;238;238;238', '2;121;180;249', '2;68;68;68'],
  ['2;203;213;225', '2;99;168;248', '2;49;50;55'],
  ['2;27;36;56', '2;28;100;200', '2;249;249;249'],
  ['5;255', '5;147', '5;238'],
  ['5;188', '5;75', '5;236'],
  ['5;235', '5;26', '5;231'],
];

interface Prefix {
  next?: Map<number, Prefix>;
  replacement?: Uint8Array;
}
const root: Prefix = {};
const encode = new TextEncoder();
function register(sequence: string, replacement: string) {
  let prefix = root;
  for (const byte of encode.encode(sequence)) {
    const next = prefix.next ??= new Map<number, Prefix>();
    if (!next.has(byte)) next.set(byte, {});
    prefix = next.get(byte)!;
  }
  prefix.replacement = encode.encode(replacement);
}

for (const [body, image, bg] of pairs) {
  for (const fg of [body, image]) {
    const color = fg === body ? '39;40m' : '34;40m';
    const attrs = '38;' + fg + ';48;' + bg + 'm';
    register('\x1b[' + attrs, '\x1b[' + color);
    register('\x1b[0;' + attrs, '\x1b[0;' + color);
    // ConPTY can emit the foreground and background separately.
    register('\x1b[38;' + fg + 'm\x1b[48;' + bg + 'm', '\x1b[' + color);
    register('\x1b[48;' + bg + 'm\x1b[38;' + fg + 'm', '\x1b[' + color);
    // Keep the existing chevron and its two cells. Only change the dim
    // styling around it, so selecting or copying still yields the same text.
    if (fg === body) register('\x1b[1m\x1b[2m\x1b[' + attrs + '› \x1b[22m', '\x1b[34;40m› \x1b[39m');
  }
}

export class CodexColors {
  private pending?: Uint8Array;

  // Match only complete SGR pairs. Retain at most one partial prefix between
  // frames, without decoding text or splitting multibyte characters.
  apply(chunk: Uint8Array): Uint8Array {
    let bytes = chunk;
    if (this.pending) {
      bytes = new Uint8Array(this.pending.length + chunk.length);
      bytes.set(this.pending);
      bytes.set(chunk, this.pending.length);
      this.pending = undefined;
    }
    let out: Uint8Array | undefined;
    let from = 0, to = 0, end = bytes.length;
    for (let i = bytes.indexOf(27); i >= 0; i = bytes.indexOf(27, i + 1)) {
      let prefix: Prefix | undefined = root;
      let j = i;
      while (prefix?.next && j < end) prefix = prefix.next.get(bytes[j++]);
      if (!prefix) continue;
      if (!prefix.replacement) {
        this.pending = bytes.slice(i);
        end = i;
        break;
      }
      out ??= new Uint8Array(bytes.length);
      out.set(bytes.subarray(from, i), to);
      to += i - from;
      out.set(prefix.replacement, to);
      to += prefix.replacement.length;
      from = j;
      i = j - 1;
    }
    if (!out) return end === bytes.length ? bytes : bytes.subarray(0, end);
    out.set(bytes.subarray(from, end), to);
    return out.subarray(0, to + end - from);
  }
}
