// Codex paints a user turn with explicit foreground/background pairs, including
// a fixed grey fallback if it couldn't query the terminal colors at startup.
// Use the same indexed colors in xterm and WT so scrollback can be recolored
// without clearing the screen or replaying output on a theme change.
const pairs = [
  // Body, attachment, turn background, optional distinct composer background.
  ['2;238;238;238', '2;121;180;249', '2;68;68;68'],
  ['2;203;213;225', '2;99;168;248', '2;49;50;55', '2;39;41;46'],
  ['2;27;36;56', '2;28;100;200', '2;249;249;249', '2;244;244;244'],
  ['2;36;48;68', '2;28;100;200', '2;242;244;246', '2;237;239;241'],
  ['5;255', '5;147', '5;238'],
  ['5;188', '5;75', '5;236', '5;235'],
  ['5;235', '5;26', '5;231', '5;255'],
  ['5;236', '5;26', '5;255'],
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

for (const [body, image, ...backgrounds] of pairs) {
  for (const bg of backgrounds) for (const fg of [body, image]) {
    const color = fg === body ? '39;40m' : '34;40m';
    const front = '38;' + fg, back = '48;' + bg;
    // ConPTY can split or reorder the two colors and prefix a reset.
    for (const start of ['\x1b[', '\x1b[0;']) {
      for (const join of [';', 'm\x1b[']) {
        register(start + front + join + back + 'm', start + color);
        register(start + back + join + front + 'm', start + color);
      }
    }
    // Keep the existing chevron and its two cells. Only change the dim
    // styling around it, so selecting or copying still yields the same text.
    if (fg === body) register('\x1b[1m\x1b[2m\x1b[' + front + ';' + back + 'm› \x1b[22m', '\x1b[34;40m› \x1b[39m');
  }
}

// Codex CLI emits explicit RGB or 256-color foregrounds after querying OSC
// 10/11. Match only its known default-background forms. Leave standalone SGR,
// custom backgrounds, OSC 8 links and ordinary ANSI errors intact.
const accents = [
  ['34', '2;137;180;250', '5;111', '2;30;102;245', '5;27'], // Markdown links
  ['34', '2;99;168;248', '5;75', '2;28;100;200', '5;26'],  // Codex prompt
  ['33', '2;246;226;183', '5;223', '2;154;104;34', '5;94', '2;160;108;36'], // model
  ['32', '2;171;223;167', '5;151', '2;60;130;45', '5;22', '2;62;134;47', '5;28'], // path
  ['35', '2;203;166;247', '5;183', '2;136;57;239', '2;235;160;172'],
  ['36', '2;116;199;236', '2;90;107;201'],
  ['31', '2;243;139;168', '5;211', '2;210;15;57', '5;124'],
  ['90', '2;125;132;142', '5;244', '2;108;115;127', '5;242', '2;113;118;130', '5;243'], // hints
];
for (const [index, ...colors] of accents) {
  for (const fg of colors) register('\x1b[38;' + fg + ';49m', '\x1b[' + index + ';49m');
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
