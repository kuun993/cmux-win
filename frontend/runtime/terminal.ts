import {NativeLayer} from './native-renderer.ts';
import {CodexColors} from './codex-colors.ts';
import {UnicodeGraphemesAddon} from '@xterm/addon-unicode-graphemes';
import {parseInit, type TerminalInfo} from './protocol.ts';
import {Channel} from './socket.ts';
import type {ITheme, Terminal as XTerm} from '@xterm/xterm';
import type {FitAddon as Fit} from '@xterm/addon-fit';

// Use the bundled UMD assets already shipped for offline Windows installations.
declare const Terminal: typeof XTerm;
declare const FitAddon: typeof import('@xterm/addon-fit');
declare const WebLinksAddon: typeof import('@xterm/addon-web-links');

const defaultSize = 14;
const defaultScrollback = 50000;
// Allow a full service snapshot (up to 64 MiB) plus a short burst of live
// output. Bound tiny frames too when WebView2 stops painting in the tray.
const maxQueuedBytes = (64 + 2) * 1024 * 1024;
const maxQueuedFrames = 4096;
const newlineKey = 'cmux-win:newline';
const shortcuts = ['shift', 'ctrl', 'alt', 'off'];
export function newlineShortcut() {
  const value = localStorage.getItem(newlineKey);
  return value && shortcuts.includes(value) ? value : 'shift';
}
export function saveNewlineShortcut(value: string) {
  if (shortcuts.includes(value)) localStorage.setItem(newlineKey, value);
}

function isNewline(event: KeyboardEvent) {
  if (event.metaKey || Number(event.ctrlKey) + Number(event.shiftKey) + Number(event.altKey) !== 1) return false;
  return newlineShortcut() === (event.shiftKey ? 'shift' : event.ctrlKey ? 'ctrl' : 'alt');
}

interface ReadingPosition {
  fontSize: number;
  cols: number;
  rows: number;
  // null follows live output, including output produced while this view is closed.
  line: number | null;
}

type ReplaySize = [offset: number, cols: number, rows: number];
type OutputFrame = {bytes: Uint8Array; reveal?: boolean; size?: ReplaySize; reset?: boolean};

// Cancel any incomplete VT sequence, then reset the parser and show the cursor.
// Keep this in xterm's byte queue after the last old write, even for split UTF-8.
const resetXterm = new TextEncoder().encode('\x18\x1bc\x1b[?25h');

function replayPrefix(init: TerminalInfo) {
  const enabled = [1, 47, 1047, 1049, 9, 1000, 1002, 1003, 1006, 1016, 2004];
  const on = Array.isArray(init.replay_modes) ? init.replay_modes.filter(m => enabled.includes(m)) : [];
  const off = Array.isArray(init.replay_modes_off) ? init.replay_modes_off.filter(m => m === 7 || m === 25) : [];
  return (on.length ? '\x1b[?' + on.join(';') + 'h' : '') + (off.length ? '\x1b[?' + off.join(';') + 'l' : '');
}

// Optional socket metadata. Keep older services working and never allocate
// an unbounded grid or reflow a long transcript for an invalid size list.
function replaySizes(sizes: TerminalInfo['replay_sizes'], start: number, end: number): ReplaySize[] {
  if (!Array.isArray(sizes) || sizes.length > 32) return [];
  let previous = start - 1;
  for (const size of sizes) {
    if (!Array.isArray(size) || size.length !== 3 || !size.every(Number.isSafeInteger)) return [];
    const [offset, cols, rows] = size;
    if (offset <= previous || offset >= end || cols < 2 || cols > 512 || rows < 1 || rows > 256) return [];
    previous = offset;
  }
  return sizes;
}

export class TerminalView {
  readonly el = document.createElement('div');
  readonly term: XTerm;
  private readonly fitAddon: Fit;
  private readonly channel: Channel;
  private lastSize = '';
  private pendingFit?: number;
  private fitFrame?: number;
  private output: OutputFrame[] = [];
  private liveGrid?: {cols: number; rows: number};
  private restore?: ReadingPosition;
  private queuedBytes = 0;
  private alive = false;
  private native?: NativeLayer;

  constructor(tid: string, host: HTMLElement, theme: ITheme, onInit: (terminal: TerminalInfo) => void,
    onLink: (uri: string, labeled: boolean) => void, saved?: ReadingPosition) {
    this.el.className = 'term-view';
    host.appendChild(this.el);
    this.term = new Terminal({
      disableStdin: true, cursorBlink: false, cursorStyle: 'bar', cursorWidth: 2, cursorInactiveStyle: 'outline',
      fontSize: saved?.fontSize ?? defaultSize, lineHeight: 1.2,
      fontFamily: '"Cascadia Mono", Consolas, "Microsoft YaHei UI", "Microsoft YaHei", monospace',
      scrollback: defaultScrollback, convertEol: false, allowProposedApi: true, theme,
      // OSC 8 can hide the destination behind an arbitrary label.
      linkHandler: {activate: (_event, uri) => onLink(uri, true)},
    });
    // Count a joined emoji or a skin-tone sequence as one glyph. Extra cells
    // wrap full-width prompts and move the next cursor-up erase to the wrong row.
    this.term.loadAddon(new UnicodeGraphemesAddon());
    this.fitAddon = new FitAddon.FitAddon();
    this.term.loadAddon(this.fitAddon);
    this.term.loadAddon(new WebLinksAddon.WebLinksAddon((_event, uri) => onLink(uri, false)));
    this.term.open(this.el);
    // xterm owns the IME anchor, including when a TUI hides the cursor. Slide
    // only the visible preedit left at the edge, in unscaled screen coordinates.
    const textarea = this.term.textarea!;
    const preview = this.el.querySelector<HTMLElement>('.composition-view')!;
    const positionPreedit = () => {
      if (!preview.classList.contains('active')) return;
      const room = preview.parentElement!.clientWidth - preview.offsetLeft;
      preview.style.translate = Math.min(0, room - preview.offsetWidth) + 'px';
      preview.scrollLeft = preview.scrollWidth;
      // xterm copies the scaled preview bounds to the textarea. Use the
      // original cell height so a native screen transform applies only once.
      textarea.style.setProperty('--ime-cell-height', preview.style.height);
    };
    textarea.addEventListener('compositionupdate', positionPreedit);
    this.term.onRender(positionPreedit);
    // SGR mouse motion counts as user input in xterm and jumps to the live
    // prompt. A hover over history has no corresponding cell in the TUI.
    this.el.addEventListener('mousemove', event => {
      const {viewportY, baseY} = this.term.buffer.active;
      if (!event.buttons && viewportY < baseY && this.term.modes.mouseTrackingMode === 'any') {
        event.stopPropagation();
      }
    }, true);
    // In the normal buffer Shift+wheel starts local reading even when the
    // program owns the mouse. Keep wheel gestures local until the live edge.
    let fractionalLines = 0;
    this.term.attachCustomWheelEventHandler(event => {
      const {type, viewportY, baseY} = this.term.buffer.active;
      if (type !== 'normal' || !baseY || this.term.modes.mouseTrackingMode === 'none' ||
          !event.deltaY || event.ctrlKey || event.altKey || event.metaKey ||
          (!event.shiftKey && viewportY === baseY)) {
        fractionalLines = 0;
        return true;
      }
      event.preventDefault();
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? this.term.rows
        : event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 1 : 1 / 40;
      if (fractionalLines * event.deltaY < 0) fractionalLines = 0;
      fractionalLines += event.deltaY * unit;
      const lines = Math.trunc(fractionalLines);
      fractionalLines -= lines;
      if (lines) this.term.scrollLines(lines);
      return false;
    });
    // xterm normally extends a selection on Shift+click. With no anchor this
    // silently drops the first drag. In scrollback force local selection:
    // screen coordinates there have no meaning for the live TUI.
    this.el.addEventListener('mousedown', event => {
      const {type, viewportY, baseY} = this.term.buffer.active;
      if (this.term.modes.mouseTrackingMode !== 'none') {
        if (type === 'normal' && viewportY < baseY && !event.shiftKey) {
          Object.defineProperty(event, 'shiftKey', {value: true});
        }
      } else if (event.button === 0 && event.shiftKey && !this.term.hasSelection()) {
        Object.defineProperty(event, 'shiftKey', {value: false});
      }
    }, true);
    const attach = () => NativeLayer.attach(this.el, this.term, () => this.resize(this.term.cols, this.term.rows), reason => {
      this.native = undefined;
      this.el.dataset.renderer = 'fallback';
      window.dispatchEvent(new CustomEvent('cmux-renderer-error', {detail: reason}));
      this.fit();
    });
    this.native = attach();
    this.restore = saved;
    let stream: string | undefined;
    let codexColors: CodexColors | undefined;
    let position = 0;
    let skip = 0;
    let replayEnd: number | undefined;
    let sizes: ReplaySize[] = [];
    let attached = false;
    let localTerminal = false;
    this.channel = new Channel('/ws/terminal/' + encodeURIComponent(tid), {
      disconnected: () => this.setAlive(false),
      ready: () => {
        this.lastSize = '';
        // A hidden native layer may be showing xterm's selection/scrollback.
        // Re-fitting that fallback on reconnect would reflow the existing grid.
        if (attached) this.resize(this.term.cols, this.term.rows);
        else this.fit();
      },
      receive: data => {
        if (typeof data !== 'string') {
          // Skip bytes already accepted into the render queue. A reconnect
          // may split a UTF-8 character or an escape sequence across frames.
          const offset = Math.min(skip, data.byteLength);
          skip -= offset;
          const raw = new Uint8Array(data, offset);
          if (!raw.length) return;
          // Use raw PTY byte offsets before recoloring. A WebSocket frame
          // can span several window resizes or contain only part of a glyph.
          for (let from = 0; from < raw.length;) {
            const size = sizes[0]?.[0] === position ? sizes.shift() : undefined;
            const to = Math.min(raw.length, from + ((sizes[0]?.[0] ?? Infinity) - position));
            const part = raw.subarray(from, to);
            position += part.length;
            from = to;
            const bytes = codexColors ? codexColors.apply(part) : part;
            const reveal = replayEnd !== undefined && position >= replayEnd;
            if (bytes.length || reveal || size) this.enqueue({bytes, reveal, size});
            if (reveal) replayEnd = undefined;
          }
          return;
        }
        const init = parseInit(data, tid);
        if (!init) return;
        localTerminal = ['shell', 'custom', 'task'].includes(init.kind);
        // ConPTY adds blank rows at the bottom on growth. Pulling history
        // back into the viewport shifts its absolute cursor addresses.
        this.term.options.windowsPty = init.pty_backend === 'conpty' ? {backend: 'conpty'} : {};
        this.setScrollback(init.terminal_scrollback);
        const {output_stream: id, buffer_start: start, buffer_length: length} = init;
        const valid = typeof id === 'string' && id.length > 0 &&
          typeof start === 'number' && Number.isSafeInteger(start) && start >= 0 &&
          typeof length === 'number' && Number.isSafeInteger(length) && length >= 0;
        if (valid && stream === id && position >= start && position <= start + length) {
          skip = position - start;
        } else {
          // Fresh service, missing history or a legacy server: rebuild once
          // from the authoritative snapshot, never on a bare socket open.
          if (attached) {
            this.cancelPendingFit();
            this.output = [];
            this.queuedBytes = 0;
            this.liveGrid = undefined;
            this.native?.dispose();
            this.native = attach();
            this.fit();
          }
          stream = valid ? id : undefined;
          codexColors = init.kind === 'codex' ? new CodexColors() : undefined;
          position = valid ? start : 0;
          skip = 0;
          // Keep a cold view off screen until both renderers reach the same
          // snapshot boundary. A reconnect that can skip bytes stays visible.
          replayEnd = valid && length ? start + length : undefined;
          sizes = replayEnd && !this.native ? replaySizes(init.replay_sizes, position, replayEnd) : [];
          if (replayEnd === undefined) this.restore = undefined;
          const prefix = valid && start > 0 ? replayPrefix(init) : '';
          this.el.ariaBusy = attached || prefix || replayEnd !== undefined ? 'true' : null;
          this.native?.schedule();
          // Neither of these local writes advances the PTY byte offset.
          // A synchronous term.reset() leaves pending writes and partial CSI
          // sequences in xterm, corrupting the first row of the new snapshot.
          if (attached) this.enqueue({bytes:resetXterm, reset:true, reveal:!prefix && replayEnd === undefined});
          if (prefix) this.enqueue({bytes:new TextEncoder().encode(prefix), reveal:replayEnd === undefined});
        }
        attached = true;
        this.setAlive(init.alive);
        onInit(init);
      },
    });
    this.term.onData(data => this.input(data));
    this.term.onResize(({cols, rows}) => this.resize(cols, rows));
    this.term.attachCustomKeyEventHandler(event => {
      if (event.type === 'keydown' && event.key === 'Enter') {
        // Let the IME accept a candidate without forwarding a submit/newline.
        if (event.isComposing || event.keyCode === 229) return false;
        if (isNewline(event)) {
          event.preventDefault();
          // Match xterm's Alt+Enter even if a truncated replay lost the
          // application's bracketed paste setting.
          if (!this.term.options.disableStdin) this.term.input('\x1b\r', true);
          return false;
        }
      }
      if (!event.ctrlKey || event.altKey || event.metaKey || event.type !== 'keydown') return true;
      // Leave Ctrl+V to the WebView's paste event, just like Ctrl+Shift+V.
      // Otherwise xterm sends SYN (0x16) to the foreground program. Let
      // xterm handle the clipboard event once, including bracketed paste.
      if (localTerminal && !event.shiftKey && event.key.toLowerCase() === 'v') return false;
      // Let the browser fire xterm's copy event. Never send ETX for a selection,
      // even if the OS clipboard is unavailable.
      if (!event.shiftKey && event.key.toLowerCase() === 'c' && this.term.hasSelection()) return false;
      if (!['=', '+', '-', '0'].includes(event.key)) return true;
      event.preventDefault();
      const size = event.key === '0' ? defaultSize : (this.term.options.fontSize ?? defaultSize) + (event.key === '-' ? -1 : 1);
      this.term.options.fontSize = Math.max(10, Math.min(24, size));
      this.fit();
      return false;
    });
  }

  private enqueue(frame: OutputFrame) {
    this.output.push(frame);
    this.queuedBytes += frame.bytes.length;
    if (this.queuedBytes >= maxQueuedBytes || this.output.length >= maxQueuedFrames) {
      this.channel.pause();
    }
    if (this.output.length === 1) this.writeNext();
  }

  // Process one binary frame at a time. A 64 MiB replay would otherwise
  // exceed xterm's write buffer and the native IPC queue before first paint.
  private writeNext() {
    const queue = this.output;
    const frame = queue[0];
    // Apply each size only once all earlier bytes have been parsed. Historical
    // cursor moves and erases must address the same cells as the original TUI.
    if (frame.size) {
      this.liveGrid ??= {cols: this.term.cols, rows: this.term.rows};
      this.term.resize(frame.size[1], frame.size[2]);
    }
    const done = () => {
      if (queue !== this.output) return;
      if (frame.reveal) {
        this.finishReplay();
        // xterm parses writes before painting its DOM rows. Wait for that
        // paint, including the restored scroll position, before showing them.
        this.term.refresh(0, this.term.rows - 1);
        requestAnimationFrame(() => {
          if (queue !== this.output) return;
          this.el.ariaBusy = null;
          this.setAlive(this.alive);
        });
      }
      queue.shift();
      this.queuedBytes -= frame.bytes.length;
      if (queue.length) this.writeNext();
      else {
        this.fitIfReady();
        this.channel.resume();
      }
    };
    if (this.native && !frame.reset) this.native.write(frame.bytes, done, frame.reveal);
    else this.term.write(frame.bytes, done);
  }

  private finishReplay() {
    const saved = this.restore;
    this.restore = undefined;
    if (this.native) {
      if (saved?.line != null) this.term.scrollToLine(saved.line);
      return;
    }
    if (!this.liveGrid && saved?.line == null) return;
    const term = this.term;
    this.liveGrid ??= {cols: term.cols, rows: term.rows};
    // A saved row number is meaningful only at the width at which it was
    // read. Recreate that grid before anchoring the line in today's layout.
    if (saved?.line != null) term.resize(saved.cols, saved.rows);
    const visible = this.el.isConnected && this.el.clientWidth && this.el.clientHeight;
    const target = (visible ? this.fitAddon.proposeDimensions() : undefined) ?? this.liveGrid;
    this.fitXterm(target, saved?.line ?? undefined);
    this.liveGrid = undefined;
    this.resize(term.cols, term.rows);
  }

  setScrollback(lines?: number) {
    if (typeof lines === 'number' && Number.isInteger(lines) && lines >= 10000 && lines <= 200000
        && lines !== this.term.options.scrollback) {
      this.term.options.scrollback = lines;
      this.native?.schedule();
    }
  }

  private resize(cols: number, rows: number) {
    if (this.liveGrid || (this.native && !this.native.hasGrid)) return;
    const next = cols + 'x' + rows;
    if (next !== this.lastSize && this.channel.send({type: 'resize', cols, rows})) this.lastSize = next;
  }

  setAlive(alive: boolean) {
    // xterm clears the selection and scrolls to the prompt before onData.
    // Keep history readable until a live terminal confirms the attachment.
    this.alive = alive;
    const interactive = alive && this.el.ariaBusy !== 'true';
    this.term.options.disableStdin = !interactive;
    this.term.options.cursorBlink = interactive;
    this.native?.schedule();
  }

  input(data: string) { return !this.term.options.disableStdin && this.channel.send({type: 'input', data}); }

  fit() {
    if (this.native || !this.lastSize || !this.alive) return this.applyFit();
    if (this.pendingFit !== undefined || this.liveGrid || !this.el.isConnected) return;
    // Coalesce divider/layout changes and let messages arriving in this frame
    // use the grid that the PTY still sees. Remeasure at the point of resize.
    this.fitFrame = requestAnimationFrame(() => {
      this.fitFrame = undefined;
      this.fitIfReady();
    });
    // Bound the wait for continuous output or a missing end marker to
    // xterm's own synchronized output timeout.
    this.pendingFit = window.setTimeout(() => this.applyFit(), 1000);
  }

  private fitIfReady() {
    // A synchronized repaint can span multiple WebSocket messages. Wait for
    // the parser to finish both the queued cursor moves and the repaint.
    if (this.pendingFit !== undefined && this.fitFrame === undefined &&
        !this.output.length && !this.term.modes.synchronizedOutputMode) this.applyFit();
  }

  private cancelPendingFit() {
    if (this.fitFrame !== undefined) cancelAnimationFrame(this.fitFrame);
    this.fitFrame = undefined;
    clearTimeout(this.pendingFit);
    this.pendingFit = undefined;
  }

  private applyFit() {
    this.cancelPendingFit();
    if (this.liveGrid || !this.el.isConnected || !this.el.clientWidth || !this.el.clientHeight) return;
    if (this.native) this.native.schedule();
    else this.fitXterm();
    this.resize(this.term.cols, this.term.rows);
  }

  private fitXterm(next = this.fitAddon.proposeDimensions(), savedLine?: number) {
    if (!next || !Number.isFinite(next.cols) || !Number.isFinite(next.rows)) return;
    const term = this.term;
    const buffer = term.buffer.active;
    const first = Math.min(savedLine ?? buffer.viewportY, buffer.baseY);
    const changed = next.cols !== term.cols || next.rows !== term.rows;
    if (first === buffer.baseY || buffer.type !== 'normal') {
      if (changed) term.resize(next.cols, next.rows);
      if (savedLine !== undefined) term.scrollToBottom();
      return;
    }
    if (!changed && savedLine === undefined) return;
    // Numeric row offsets change when long lines wrap. Anchor the first
    // logical line, which survives when its continuation rows are merged.
    let line = first;
    while (line > 0 && buffer.getLine(line)?.isWrapped) line--;
    const column = (first - line) * term.cols;
    const marker = term.registerMarker(line - buffer.baseY - buffer.cursorY);
    try {
      if (changed) term.resize(next.cols, next.rows);
      if (!marker || marker.isDisposed) return;
      let top = marker.line;
      const limit = Math.min(buffer.baseY, top + Math.floor(column / term.cols));
      while (top < limit && buffer.getLine(top + 1)?.isWrapped) top++;
      term.scrollToLine(top);
      // xterm 6 applies scrollToLine as a relative delta. Its scrollbar
      // can still have the old height when the buffer has already resized.
      if (buffer.viewportY !== top) term.scrollToLine(top);
    } finally {
      marker?.dispose();
    }
  }

  focus() { this.term.focus(); }

  readingPosition(): ReadingPosition {
    // Switching away again during reconstruction must not save a partial frame.
    if (this.restore) return this.restore;
    const {viewportY, baseY} = this.term.buffer.active;
    const {cols, rows} = this.liveGrid ?? this.term;
    const line = this.el.ariaBusy !== 'true' && viewportY < baseY ? viewportY : null;
    return {fontSize: this.term.options.fontSize ?? defaultSize, cols, rows, line};
  }

  dispose() {
    this.cancelPendingFit();
    this.output = [];
    this.native?.dispose();
    this.channel.dispose();
    this.term.dispose();
    this.el.remove();
  }
}
