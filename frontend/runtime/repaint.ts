import type {Terminal} from '@xterm/xterm';

// In the bundled xterm 6 DOM renderer a scroll refreshes the selection, even
// when empty. That path calls renderRows directly and bypasses DEC 2026.
// Keep the existing rows in place while parsing the replacement transcript.
// This is the only dependency on the DOM renderer internals. Other renderers
// keep their normal paint path if this hook is unavailable.
function holdRows(term: Terminal) {
  type Renderer = {renderRows(start: number, end: number): void};
  const core = (term as Terminal & {
    _core?: {_renderService?: {_renderer?: {value?: Renderer}}};
  })._core;
  const renderer = core?._renderService?._renderer?.value;
  if (typeof renderer?.renderRows !== 'function') return;
  const render = renderer.renderRows;
  const hold = () => {};
  if (!Reflect.set(renderer, 'renderRows', hold)) return;
  return () => {
    if (renderer.renderRows === hold) renderer.renderRows = render;
  };
}

export class TranscriptRepaint {
  private frame?: {
    release: () => void;
    reading?: {line: number | null; base: number};
    synchronized: boolean;
    deadline: number;
  };
  private timer?: number;
  private readonly term: Terminal;
  private readonly finished: () => void;

  constructor(term: Terminal, enabled: () => boolean, finished: () => void) {
    this.term = term;
    this.finished = finished;
    // Observe complete parser sequences, including those split across packets.
    // Returning false leaves erasure, cursor movement and mode changes to xterm.
    term.parser.registerCsiHandler({final:'J'}, ([mode]) => {
      if ((mode === 2 || mode === 3) && enabled()) this.begin(mode === 3 ? 'history' : 'screen');
      return false;
    });
    // Kimi's incremental replies erase individual lines and scroll without
    // clearing the screen. Guard only if parsing yields mid-update.
    // A complete update in one pass can use xterm's normal paint path.
    term.onWriteParsed(() => {
      if (!this.frame && term.modes.synchronizedOutputMode && enabled()) this.begin('incremental');
    });
    term.parser.registerCsiHandler({prefix:'?', final:'l'}, params => {
      if (params.includes(2026)) this.finish();
      return false;
    });
    // A keystroke returns to the prompt even if the buffer is temporarily
    // too short for xterm's normal scroll-on-input behavior to take effect.
    term.onKey(() => {
      if (this.frame?.reading && term.options.scrollOnUserInput) this.frame.reading.line = null;
    });
    term.buffer.onBufferChange(() => this.cancel());
  }

  get active() { return !!this.frame; }
  get replacingHistory() { return !!this.frame?.reading; }
  get line() { return this.frame?.reading?.line ?? null; }

  private begin(kind: 'incremental' | 'screen' | 'history') {
    const {type, baseY, viewportY} = this.term.buffer.active;
    if (type !== 'normal') return;
    if (!this.frame) {
      const synchronized = this.term.modes.synchronizedOutputMode;
      // Plain screen clears are common in progress displays. Only coalesce
      // unmarked writes when the application actually purges scrollback.
      if (!synchronized && !(kind === 'history' && baseY)) return;
      const release = holdRows(this.term);
      if (!release) return;
      this.frame = {
        release, synchronized, deadline: performance.now() + 4000,
      };
    }
    // Appends leave history intact. Let xterm track wheel input and trimmed
    // lines until a screen clear actually starts replacing the transcript.
    if (kind !== 'incremental') {
      this.frame.reading ??= {line: viewportY < baseY ? viewportY : null, base: baseY};
    }
    this.progress();
  }

  // A long reply may still be arriving when xterm's one-second timer expires.
  // Bound both idle time and total time in case a program omits the end marker.
  progress() {
    if (!this.frame) return;
    const remaining = this.frame.deadline - performance.now();
    if (remaining <= 0) return this.finish();
    clearTimeout(this.timer);
    const idle = this.frame.synchronized ? 1000 : 80;
    this.timer = window.setTimeout(() => this.finish(), Math.min(idle, remaining));
  }

  // Wheel input is relative to what the user sees, not a half-written buffer.
  scroll(lines: number) {
    const f = this.frame?.reading;
    if (!f) return;
    const next = Math.max(0, (f.line ?? f.base) + lines);
    f.line = next >= f.base ? null : next;
  }

  private finish() {
    const f = this.frame;
    if (!f) return;
    this.cancel();
    if (f.reading) {
      const {baseY} = this.term.buffer.active;
      const line = Math.min(f.reading.line ?? baseY, baseY);
      this.term.scrollToLine(line);
      // xterm's scrollbar height can lag a purge by one scroll event.
      if (this.term.buffer.active.viewportY !== line) this.term.scrollToLine(line);
    }
    this.term.refresh(0, this.term.rows - 1);
    this.finished();
  }

  cancel() {
    clearTimeout(this.timer);
    this.frame?.release();
    this.frame = undefined;
  }
}
