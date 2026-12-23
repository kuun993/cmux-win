import {NativeLayer} from './native-renderer.ts';
import {CodexColors} from './codex-colors.ts';
import {Unicode11Addon} from '@xterm/addon-unicode11';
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
  // null follows live output, including output produced while this view is closed.
  line: number | null;
}

export class TerminalView {
  readonly el = document.createElement('div');
  readonly term: XTerm;
  private readonly fitAddon: Fit;
  private readonly channel: Channel;
  private lastSize = '';
  private output: {bytes: Uint8Array; reveal: boolean}[] = [];
  private restoreLine?: number;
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
    // Match the two cells used by modern CLIs for emoji such as 🔵 and 🟡.
    this.term.loadAddon(new Unicode11Addon());
    this.term.unicode.activeVersion = '11';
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
    // xterm normally extends a selection on Shift+click. With no anchor this
    // silently drops the first drag. Keep Shift intact for mouse-aware TUIs.
    this.el.addEventListener('mousedown', event => {
      if (event.button === 0 && event.shiftKey && !this.term.hasSelection() &&
          this.term.modes.mouseTrackingMode === 'none') {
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
    this.restoreLine = saved?.line ?? undefined;
    let stream: string | undefined;
    let codexColors: CodexColors | undefined;
    let position = 0;
    let skip = 0;
    let replayEnd: number | undefined;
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
          // Reconnection offsets always refer to the original PTY bytes.
          position += raw.length;
          const bytes = codexColors ? codexColors.apply(raw) : raw;
          const reveal = replayEnd !== undefined && position >= replayEnd;
          if (bytes.length || reveal) this.enqueue(bytes, reveal);
          if (reveal) replayEnd = undefined;
          return;
        }
        const init = parseInit(data, tid);
        if (!init) return;
        localTerminal = ['shell', 'custom', 'task'].includes(init.kind);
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
            this.output = [];
            this.queuedBytes = 0;
            this.native?.dispose();
            this.term.reset();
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
          if (replayEnd === undefined) this.restoreLine = undefined;
          this.el.ariaBusy = replayEnd === undefined ? null : 'true';
          this.native?.schedule();
          if (valid && start > 0 && Array.isArray(init.replay_modes)) {
            // This prefix describes discarded bytes and must never advance the
            // stream offset or be sent back to the PTY as keyboard input.
            const modes = init.replay_modes.filter(m => [47, 1047, 1049, 9, 1000, 1002, 1003, 1006, 1016, 2004].includes(m));
            if (modes.length) this.enqueue(new TextEncoder().encode('\x1b[?' + modes.join(';') + 'h'));
          }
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

  private enqueue(bytes: Uint8Array, reveal = false) {
    this.output.push({bytes, reveal});
    this.queuedBytes += bytes.length;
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
    const done = () => {
      if (queue !== this.output) return;
      if (frame.reveal) {
        if (this.restoreLine !== undefined) this.term.scrollToLine(this.restoreLine);
        this.restoreLine = undefined;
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
      else this.channel.resume();
    };
    if (this.native) this.native.write(frame.bytes, done, frame.reveal);
    else this.term.write(frame.bytes, done);
  }

  setScrollback(lines?: number) {
    if (typeof lines === 'number' && Number.isInteger(lines) && lines >= 10000 && lines <= 200000
        && lines !== this.term.options.scrollback) {
      this.term.options.scrollback = lines;
      this.native?.schedule();
    }
  }

  private resize(cols: number, rows: number) {
    if (this.native && !this.native.hasGrid) return;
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
    if (!this.el.isConnected || !this.el.clientWidth || !this.el.clientHeight) return;
    if (this.native) this.native.schedule();
    else this.fitAddon.fit();
    this.resize(this.term.cols, this.term.rows);
  }

  focus() { this.term.focus(); }

  readingPosition(): ReadingPosition {
    const {viewportY, baseY} = this.term.buffer.active;
    // Switching away again during reconstruction must not save a partial frame.
    const line = this.restoreLine ?? (viewportY < baseY ? viewportY : null);
    return {fontSize: this.term.options.fontSize ?? defaultSize, line};
  }

  dispose() {
    this.output = [];
    this.native?.dispose();
    this.channel.dispose();
    this.term.dispose();
    this.el.remove();
  }
}
