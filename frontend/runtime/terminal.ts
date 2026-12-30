import {NativeLayer} from './native-renderer.ts';
import {TranscriptRepaint} from './repaint.ts';
import {CodexColors} from './codex-colors.ts';
import {CodexHistory} from './codex-history.ts';
import {UnicodeGraphemesAddon} from '@xterm/addon-unicode-graphemes';
import {parseInit, type Layout, type TerminalInfo} from './protocol.ts';
import {Channel} from './socket.ts';
import type {ITheme, Terminal as XTerm} from '@xterm/xterm';
import type {FitAddon as Fit} from '@xterm/addon-fit';

// Use the bundled UMD assets already shipped for offline Windows installations.
declare const Terminal: typeof XTerm;
declare const FitAddon: typeof import('@xterm/addon-fit');
declare const WebLinksAddon: typeof import('@xterm/addon-web-links');

const defaultSize = 14;
const gridFont = {
  fontSize: defaultSize, lineHeight: 1.2,
  fontFamily: '"Cascadia Mono", Consolas, "Microsoft YaHei UI", "Microsoft YaHei", monospace',
};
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
// Match MAX_REPLAY_SIZES in native/service/src/terminal.rs.
const maxReplaySizes = 128;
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
  if (!Array.isArray(sizes) || sizes.length > maxReplaySizes) return [];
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
  private fitTimer?: number;
  private fitDeadline = 0;
  private output: OutputFrame[] = [];
  private liveGrid?: {cols: number; rows: number};
  private restore?: ReadingPosition;
  private queuedBytes = 0;
  private alive = false;
  private native?: NativeLayer;
  private thread?: string;
  private history?: CodexHistory;
  private readonly repaint: TranscriptRepaint;
  private readonly bounds: ResizeObserver;

  // Measure with the same character metrics, padding and scrollbar as a real
  // tab, before starting the child. No PTY, socket or native layer is opened.
  static measureGrids(parent: HTMLElement, layout?: Layout, split?: 'row' | 'col') {
    if (!parent.clientWidth || !parent.clientHeight) return [];
    const probe = document.createElement('div');
    probe.className = 'pane grid-probe';
    probe.ariaHidden = 'true';
    probe.innerHTML = '<div class="pane-header"></div><div class="term-host"><div class="term-view"></div></div>';
    parent.appendChild(probe);
    // Use the normal initial column count: the DOM renderer rounds the
    // entire row to device pixels before calculating each cell's width.
    const term = new Terminal({...gridFont, rows: 1, scrollback: 1});
    try {
      const fit = new FitAddon.FitAddon();
      term.loadAddon(fit);
      term.open(probe.querySelector<HTMLElement>('.term-view')!);
      // Templates may start several hidden tabs before any one of them has a
      // view. Measure each leaf once, in the service's depth-first launch order.
      const divider = parseFloat(getComputedStyle(parent).getPropertyValue('--divider-size'));
      const grids: ReturnType<Fit['proposeDimensions']>[] = [];
      function visit(node: Layout | undefined, width: number, height: number) {
        if (node?.type === 'split') {
          const ratio = Math.max(0.1, Math.min(0.9, node.ratio ?? 0.5));
          const vertical = ['col', 'v', 'down'].includes(node.dir);
          const span = (vertical ? height : width) - divider;
          visit(node.a, vertical ? width : span * ratio, vertical ? span * ratio : height);
          visit(node.b, vertical ? width : span * (1 - ratio), vertical ? span * (1 - ratio) : height);
          return;
        }
        probe.style.width = Math.max(0, width) + 'px';
        probe.style.height = Math.max(0, height) + 'px';
        const grid = fit.proposeDimensions();
        const valid = grid && grid.cols >= 2 && grid.cols <= 1000 && grid.rows >= 1 && grid.rows <= 500;
        for (let i = 0; i < (node?.tabs?.length ?? 1); i++) grids.push(valid ? grid : undefined);
      }
      const {width, height} = parent.getBoundingClientRect();
      visit(layout, split === 'row' ? (width - divider) / 2 : width, split === 'col' ? (height - divider) / 2 : height);
      return grids;
    } finally {
      term.dispose();
      probe.remove();
    }
  }

  newTabGrid() {
    if (!this.el.isConnected || this.term.options.fontSize !== defaultSize) return;
    if (this.native?.hasGrid) return {cols: this.term.cols, rows: this.term.rows};
    return this.fitAddon.proposeDimensions();
  }

  constructor(private tid: string, host: HTMLElement, theme: ITheme, onInit: (terminal: TerminalInfo) => void,
    private readonly onLink: (uri: string, labeled: boolean) => void, saved?: ReadingPosition) {
    this.el.className = 'term-view';
    host.appendChild(this.el);
    this.term = new Terminal({
      disableStdin: true, cursorBlink: false, cursorStyle: 'bar', cursorWidth: 2, cursorInactiveStyle: 'outline',
      ...gridFont, fontSize: saved?.fontSize ?? defaultSize,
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
    this.repaint = new TranscriptRepaint(this.term,
      () => !this.native && this.el.ariaBusy !== 'true' && this.el.isConnected,
      () => this.fitIfReady());
    // The outer workspace need not resize when a tab mounts or a split changes.
    this.bounds = new ResizeObserver(() => this.fit());
    this.bounds.observe(this.el);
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
    // Check the boundary before xterm processes the wheel. The gesture that
    // reaches row zero should still let the user read that row.
    this.term.element!.addEventListener('wheel', event => {
      const {type, viewportY} = this.term.buffer.active;
      if (!this.history && this.thread && this.alive && type === 'normal' && viewportY === 0 &&
          event.deltaY < 0 && !event.ctrlKey && !event.altKey && !event.metaKey &&
          !this.repaint.replacingHistory && this.el.ariaBusy !== 'true') {
        event.preventDefault();
        event.stopPropagation();
        this.openHistory(true);
      }
    }, {capture:true, passive:false});
    // Local reading wins for remote Codex in the normal buffer. Other TUIs
    // that own the mouse retain their usual Shift+wheel shortcut.
    let fractionalLines = 0;
    this.term.attachCustomWheelEventHandler(event => {
      const {type, viewportY, baseY} = this.term.buffer.active;
      if (this.history) return false;
      const tracksMouse = this.term.modes.mouseTrackingMode !== 'none';
      const local = this.repaint.replacingHistory
        ? !!this.thread || !tracksMouse || event.shiftKey || this.repaint.line != null
        : tracksMouse && baseY && (!!this.thread || event.shiftKey || viewportY < baseY);
      if (type !== 'normal' || !local || !event.deltaY || event.ctrlKey || event.altKey || event.metaKey) {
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
      if (lines && this.repaint.replacingHistory) this.repaint.scroll(lines);
      else if (lines) this.term.scrollLines(lines);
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
            this.repaint.cancel();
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
        this.setThread(init);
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
      this.fit(true);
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
      this.repaint.progress();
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
    if (this.liveGrid || !this.el.isConnected || !this.el.clientWidth || !this.el.clientHeight ||
        (this.native && !this.native.hasGrid)) return;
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

  fit(zoom = false) {
    if (this.native || !this.lastSize || !this.alive) return this.applyFit();
    if (this.liveGrid || !this.el.isConnected) return;
    const now = performance.now();
    if (this.pendingFit === undefined) {
      this.fitDeadline = now + 200;
      this.pendingFit = window.setTimeout(this.forceFit, 1000);
    } else if (!zoom && (this.fitTimer === undefined || now >= this.fitDeadline)) return;
    clearTimeout(this.fitTimer);
    // A zoom has already changed the cell metrics. Don't let the next
    // scroll gesture target the old grid while waiting for a divider drag.
    if (zoom) {
      this.fitTimer = undefined;
      this.fitIfReady();
      return;
    }
    // A divider drag can otherwise cause a PTY redraw and a full history
    // reflow on every frame. Wait for a pause, but keep long drags responsive.
    this.fitTimer = window.setTimeout(() => {
      this.fitTimer = undefined;
      this.fitIfReady();
    }, Math.min(60, this.fitDeadline - now));
  }

  private readonly forceFit = () => {
    // If the redraw outlives xterm's sync timeout, retain the fallback
    // until the redraw completes or reaches its own deadline.
    if (this.repaint.active) this.pendingFit = window.setTimeout(this.forceFit, 100);
    else this.applyFit();
  };

  private fitIfReady() {
    // A synchronized repaint can span multiple WebSocket messages. Wait for
    // the parser to finish both the queued cursor moves and the repaint.
    if (this.pendingFit !== undefined && this.fitTimer === undefined &&
        !this.output.length && !this.repaint.active && !this.term.modes.synchronizedOutputMode) this.applyFit();
  }

  private cancelPendingFit() {
    clearTimeout(this.fitTimer);
    this.fitTimer = undefined;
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

  setThread(meta: TerminalInfo) {
    const thread = meta.kind === 'codex' && !meta.spec.thread_empty ? meta.spec.thread_id : undefined;
    if (this.thread !== thread) this.closeHistory(false);
    this.thread = thread;
  }

  openHistory(fromWheel = false) {
    if (this.history) return this.history.focus();
    if (!this.thread) return;
    this.history = new CodexHistory(this.tid, this.thread, this.term, this.el,
      () => this.closeHistory(true), fromWheel, uri => this.onLink(uri, true));
  }

  private closeHistory(focus: boolean) {
    this.history?.dispose();
    this.history = undefined;
    if (focus) this.term.focus();
  }

  focus() {
    if (this.history) this.history.focus();
    else this.term.focus();
  }

  readingPosition(): ReadingPosition {
    // Switching away again during reconstruction must not save a partial frame.
    if (this.restore) return this.restore;
    const {viewportY, baseY} = this.term.buffer.active;
    const {cols, rows} = this.liveGrid ?? this.term;
    const line = this.repaint.replacingHistory ? this.repaint.line
      : this.el.ariaBusy !== 'true' && viewportY < baseY ? viewportY : null;
    return {fontSize: this.term.options.fontSize ?? defaultSize, cols, rows, line};
  }

  dispose() {
    this.closeHistory(false);
    this.repaint.cancel();
    this.bounds.disconnect();
    this.cancelPendingFit();
    this.output = [];
    this.native?.dispose();
    this.channel.dispose();
    this.term.dispose();
    this.el.remove();
  }
}
