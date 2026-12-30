import type {ITheme, Terminal} from '@xterm/xterm';
import {t} from './i18n.ts';

type Mode = 'xterm' | 'auto' | 'windows';
const storageKey = 'cmux-win:renderer';
export function rendererMode(): Mode {
  const value = localStorage.getItem(storageKey);
  return value === 'windows' || value === 'auto' ? value : 'xterm';
}
export function saveRenderer(value: string) {
  if (value === rendererMode() || !['xterm', 'auto', 'windows'].includes(value)) return false;
  localStorage.setItem(storageKey, value);
  return true;
}

type Render = (request: Record<string, unknown>) => Promise<unknown>;
interface NativeGrid {
  cols: number;
  rows: number;
  pixelWidth?: number;
  pixelHeight?: number;
  selectionOverlay?: boolean;
  preeditClip?: boolean;
  nativeViewport?: boolean;
  historyRows?: number;
}

// Buffer coordinates include scrollback. WT paints only the visible cells,
// and the selection end (including column zero on the next line) is exclusive.
function selectionRects(term: Terminal, column: boolean): number[][] {
  const range = term.getSelectionPosition();
  if (!range) return [];
  const {start, end} = range;
  const {cols, rows} = term;
  const {viewportY} = term.buffer.active;
  if (column) {
    const y = Math.max(0, start.y - viewportY);
    const height = Math.min(rows, end.y - viewportY + 1) - y;
    const width = Math.abs(end.x - start.x);
    return height > 0 && width ? [[Math.min(start.x, end.x), y, width, height]] : [];
  }
  const from = Math.max(0, (start.y - viewportY) * cols + start.x);
  const to = Math.min(rows * cols, (end.y - viewportY) * cols + end.x);
  if (from >= to) return [];
  const top = Math.floor(from / cols), bottom = Math.floor((to - 1) / cols);
  const left = from % cols, right = (to - 1) % cols + 1;
  if (top === bottom) return [[left, top, right - left, 1]];
  const rects = [[left, top, cols - left, 1]];
  if (bottom > top + 1) rects.push([0, top + 1, cols, bottom - top - 1]);
  rects.push([0, bottom, right, 1]);
  return rects;
}
function bridge() {
  return (window as Window & {cmuxDesktop?: {api?: {render?: Render}}}).cmuxDesktop?.api?.render;
}
export const hasNativeRenderer = () => typeof bridge() === 'function';

const colors = ['background', 'foreground', 'selectionBackground',
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta',
  'brightCyan', 'brightWhite'] as const;
function palette(theme: ITheme) {
  return colors.map(key => {
    const rgb = parseInt((theme[key] || '#000000').slice(1), 16);
    return ((rgb & 255) << 16) | (rgb & 0xff00) | (rgb >> 16);
  });
}

let serial = 0;
const overlays = ['dialog[open]', '.modal-backdrop:not(.hidden)', '#workspace-tasks:not(.hidden)',
  '#notify-panel:not(.hidden)', '#drop-overlay:not(.hidden)',
  '.toast.show', '.divider.dragging'].join(',');

// The HWND is display-only. xterm keeps parsing the original byte stream for
// input modes, IME, selection, scrollback and immediate fallback. Only one
// socket ever responds to terminal queries or sends keystrokes.
export class NativeLayer {
  private id = ++serial;
  private decoder = new TextDecoder();
  private pending = '';
  private sending = false;
  private drain = false;
  private hidden = false;
  private resumeOutput?: () => void;
  private initial: {bytes: Uint8Array; done?: () => void}[] = [];
  private stopped = false;
  private busy = false;
  private reschedule = false;
  private frame = 0;
  private layout = '';
  private screen: HTMLElement;
  private composition: HTMLElement;
  private grid?: NativeGrid;
  private dragging = false;
  private column = false;
  private lastSelection = '[]';
  private lastOffset = -1;
  private lastCaret = '';
  private lastPreedit = '';
  private overlayFailed = false;
  private shown = false;
  private readingLocalHistory = false;
  private observer: MutationObserver;
  private resize: ResizeObserver;
  private listeners: {dispose(): void}[] = [];
  private send: Render;
  private el: HTMLElement;
  private term: Terminal;
  private fallback: (reason: string) => void;

  static attach(el: HTMLElement, term: Terminal, ready: () => void, fallback: (reason: string) => void) {
    const mode = rendererMode();
    if (mode === 'xterm') return;
    const render = bridge();
    if (render) return new NativeLayer(el, term, render, ready, fallback);
    if (mode === 'windows') fallback(t('当前窗口不支持原生控件，请使用新版 Windows 桌面端', 'Native rendering requires a newer Windows desktop app'));
  }

  private constructor(el: HTMLElement, term: Terminal, send: Render, private ready: () => void,
    fallback: (reason: string) => void) {
    this.el = el;
    this.term = term;
    this.screen = el.querySelector<HTMLElement>('.xterm-screen')!;
    this.composition = this.screen.querySelector<HTMLElement>('.composition-view')!;
    this.send = send;
    this.fallback = fallback;
    this.resize = new ResizeObserver(() => {
      this.alignScreen();
      this.schedule();
    });
    this.resize.observe(el);
    this.resize.observe(this.screen);
    this.observer = new MutationObserver(changes => {
      if (changes.some(c => c.target === this.composition ||
          (c.target instanceof Element && !c.target.closest('.xterm')))) this.schedule();
    });
    this.observer.observe(document.body, {attributes: true, subtree: true, childList: true,
      attributeFilter: ['class', 'open', 'hidden', 'style']});
    this.listeners = [term.onScroll(this.schedule), term.onSelectionChange(this.schedule),
      term.onRender(this.schedule)];
    el.addEventListener('focusin', this.schedule);
    el.addEventListener('focusout', this.schedule);
    window.addEventListener('focus', this.schedule);
    el.addEventListener('mousedown', this.mouse, true);
    el.addEventListener('wheel', this.normalizeCoords, {capture: true, passive: true});
    window.addEventListener('cmux:wheel', this.nativeWheel);
    window.addEventListener('mousemove', this.mouse, true);
    window.addEventListener('mouseup', this.mouse, true);
    window.addEventListener('blur', this.endDrag);
    window.addEventListener('resize', this.schedule);
    document.addEventListener('visibilitychange', this.schedule);
    this.schedule();
  }

  get hasGrid() { return !!this.grid; }

  // Keep xterm's selection layer on the same physical cells as the HWND.
  // Resizing the PTY to fit the other font during a drag would reflow the text.
  private alignScreen() {
    const {grid, screen, el} = this;
    if (!grid || !screen.offsetWidth || !screen.offsetHeight || !el.clientWidth || !el.clientHeight) return;
    const width = Math.min(el.clientWidth, (grid.pixelWidth ?? Infinity) / devicePixelRatio);
    const height = Math.min(el.clientHeight, (grid.pixelHeight ?? Infinity) / devicePixelRatio);
    screen.style.transformOrigin = '0 0';
    screen.style.transform = 'scale(' + width / screen.offsetWidth + ',' + height / screen.offsetHeight + ')';
  }

  private endDrag = () => {
    this.dragging = false;
    this.schedule();
  };

  // A WM_MOUSEWHEEL delivered to the display-only HWND never reaches the
  // browser. Re-enter xterm's normal wheel path so it chooses between local
  // scrollback and reporting the correct cell to a mouse-aware TUI.
  private nativeWheel = (event: Event) => {
    if (!(event instanceof CustomEvent) || !Array.isArray(event.detail)) return;
    const [id, x, y, delta, keys, alt] = event.detail;
    const {grid, screen} = this;
    if (id !== this.id || !grid || ((!this.shown || this.hidden) && !this.readingLocalHistory) ||
        this.el.ariaBusy === 'true' || !screen.isConnected ||
        !delta || document.hidden || document.querySelector(overlays)) return;
    const rect = screen.getBoundingClientRect();
    const width = grid.pixelWidth ?? rect.width * devicePixelRatio;
    const height = grid.pixelHeight ?? rect.height * devicePixelRatio;
    if (!rect.width || !rect.height || x < 0 || y < 0 || x >= width || y >= height) return;
    const wheel = new WheelEvent('wheel', {
      bubbles: true, cancelable: true, view: window,
      clientX: rect.left + x * rect.width / width, clientY: rect.top + y * rect.height / height,
      deltaY: -delta, ctrlKey: !!(keys & 8), shiftKey: !!(keys & 4), altKey: alt,
    });
    // Chromium assigns synthetic wheelDeltaY the same sign as deltaY, unlike
    // a physical wheel. xterm uses the former for scrollback, the latter for VT.
    Object.defineProperty(wheel, 'wheelDeltaY', {value: delta});
    screen.dispatchEvent(wheel);
  };

  // xterm 6 subtracts the screen origin but uses unscaled cell sizes.
  // Normalize before it handles selection or reports mouse and wheel events to a TUI.
  private normalizeCoords = (event: MouseEvent) => {
    if (!this.grid) return;
    const rect = this.screen.getBoundingClientRect();
    if (rect.width && rect.height) {
      Object.defineProperties(event, {
        clientX: {value: rect.left + (event.clientX - rect.left) * this.screen.offsetWidth / rect.width},
        clientY: {value: rect.top + (event.clientY - rect.top) * this.screen.offsetHeight / rect.height},
      });
    }
  };

  private mouse = (event: MouseEvent) => {
    if (!this.grid) return;
    if (event.type === 'mousedown') {
      this.dragging = event.button === 0;
      if (this.dragging) this.column = event.altKey && event.detail === 1;
    } else if (!this.dragging && (event.type !== 'mousemove' || event.buttons ||
        !(event.target instanceof Node) || !this.el.contains(event.target))) {
      return;
    }
    this.normalizeCoords(event);
    // onSelectionChange fires on mouseup. Check the live selection while
    // dragging too, so the user can see the highlight before releasing.
    if (event.type === 'mouseup') this.endDrag();
    else if (this.dragging) this.schedule();
  };

  write(bytes: Uint8Array, done: () => void, reveal = false) {
    // Absolute cursor moves in replayed output would otherwise be clamped to
    // xterm's temporary row count before the first native layout returns.
    this.pending += this.decoder.decode(bytes, {stream: true});
    const parsed = () => {
      if (!this.stopped && (this.pending.length > 256 * 1024 || (reveal && (this.pending || this.sending)))) {
        this.drain = reveal;
        this.resumeOutput = done;
      } else done();
    };
    if (this.grid) this.term.write(bytes, parsed);
    else this.initial.push({bytes, done: parsed});
    this.schedule();
  }

  private resume() {
    const next = this.resumeOutput;
    this.resumeOutput = undefined;
    this.drain = false;
    next?.();
  }

  private replayInitial() {
    for (const {bytes, done} of this.initial) this.term.write(bytes, done);
    this.initial = [];
  }

  schedule = () => {
    if (this.stopped || this.frame) return;
    if (this.busy) {
      this.reschedule = true;
      return;
    }
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      if (!this.busy) void this.flush();
    });
  };

  private useLocalHistory() {
    const {baseY, viewportY} = this.term.buffer.active;
    // The two parsers can wrap or discard different rows. Keep the display
    // and selection on one grid for the rest of this reading gesture.
    if (viewportY === baseY) this.readingLocalHistory = false;
    else if (this.grid && (!this.grid.nativeViewport ||
        (this.grid.historyRows !== undefined && this.grid.historyRows !== baseY))) {
      this.readingLocalHistory = true;
    }
    return this.readingLocalHistory;
  }

  private geometry() {
    const {el, term} = this;
    const r = el.getBoundingClientRect();
    const ratio = devicePixelRatio;
    if (!el.isConnected || document.hidden || r.width < 48 || r.height < 32 ||
        r.left < 0 || r.top < 0 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1 ||
        document.querySelector(overlays) || el.querySelector('.codex-history') ||
        // Older desktop hosts cannot expose just the WebView's IME text.
        (!this.grid?.preeditClip && this.composition.classList.contains('active')) ||
        (this.grid && (!this.grid.selectionOverlay || this.overlayFailed) && term.hasSelection()) ||
        this.useLocalHistory()) return;
    const x = Math.ceil(r.left * ratio), y = Math.ceil(r.top * ratio);
    return {x, y, width: Math.floor(r.right * ratio) - x, height: Math.floor(r.bottom * ratio) - y,
      hidden: this.el.ariaBusy === 'true' || undefined,
      dpi: Math.round(96 * ratio), font: Math.round((term.options.fontSize || 14) * .75),
      palette: palette(term.options.theme || {})};
  }

  // Keep WT visible during composition. The preedit is already positioned by
  // xterm, including right-edge translation and the screen's CSS transform.
  // Only its bounds in physical pixels cross the desktop bridge.
  private preeditRect(layout: {x: number; y: number; width: number; height: number}) {
    if (!this.composition.classList.contains('active')) return null;
    const box = this.composition.getBoundingClientRect();
    if (!box.width || !box.height) return null;
    const x = Math.max(0, Math.floor(box.left * devicePixelRatio) - layout.x);
    const y = Math.max(0, Math.floor(box.top * devicePixelRatio) - layout.y);
    const right = Math.min(this.grid?.pixelWidth ?? layout.width, Math.ceil(box.right * devicePixelRatio) - layout.x);
    const bottom = Math.min(this.grid?.pixelHeight ?? layout.height, Math.ceil(box.bottom * devicePixelRatio) - layout.y);
    return right > x && bottom > y ? [x, y, right - x, bottom - y] : null;
  }

  // Serialize layout, output and disposal. A late response for an old pane
  // can never resize the new view or resurrect a disposed HWND.
  private async flush() {
    this.busy = true;
    let again = false;
    this.reschedule = false;
    try {
      const layout = this.geometry();
      const key = JSON.stringify(layout);
      if (!layout && this.shown) {
        await this.send({kind: 'hide', id: this.id});
        this.shown = false;
        this.hidden = true;
        // Keep the WT badge in place while the IME paints over the same grid.
        if (!this.composition.classList.contains('active')) delete this.el.dataset.renderer;
      } else if (layout && (!this.shown || key !== this.layout)) {
        const {baseY, viewportY} = this.term.buffer.active;
        const offset = Math.max(0, baseY - viewportY);
        const grid = await this.send({kind: 'layout', id: this.id,
          layout: offset ? {...layout, offset} : layout}) as NativeGrid;
        if (this.stopped) return;
        if (!Number.isInteger(grid?.cols) || !Number.isInteger(grid?.rows) ||
            grid.cols < 2 || grid.cols > 32767 || grid.rows < 1 || grid.rows > 32767) {
          throw new Error(t('原生控件未返回有效尺寸', 'Invalid size from the native renderer'));
        }
        this.layout = key;
        this.hidden = !!layout.hidden;
        this.shown = true;
        this.grid = grid;
        this.lastOffset = -1;
        this.lastSelection = '[]';
        this.lastPreedit = '';
        this.term.resize(grid.cols, grid.rows);
        this.alignScreen();
        this.ready();
        this.replayInitial();
        this.el.dataset.renderer = 'windows';
      }
      // An initial visible layout may have been in flight when the socket
      // announced a replay. Never send old frames to that visible HWND.
      if (this.layout && this.pending && !this.stopped && (this.hidden || this.el.ariaBusy !== 'true')) {
        let end = Math.min(this.pending.length, 120000);
        if (/[\uD800-\uDBFF]/.test(this.pending[end - 1])) end--;
        const data = this.pending.slice(0, end);
        this.pending = this.pending.slice(end);
        this.sending = true;
        const result = await this.send({kind: 'output', id: this.id, data}) as {historyRows?: number} | null;
        this.sending = false;
        if (this.grid && typeof result?.historyRows === 'number') this.grid.historyRows = result.historyRows;
        if (!this.stopped && (this.drain ? !this.pending : this.pending.length < 128 * 1024)) this.resume();
        if (this.lastOffset > 0) this.lastOffset = -1;
      }
      if (!this.stopped && layout && !this.hidden && this.grid?.preeditClip) {
        const rect = this.preeditRect(layout);
        const bounds = rect?.join(',') ?? '';
        if (bounds !== this.lastPreedit) {
          if (await this.send({kind: 'preedit', id: this.id, rect}) !== true) {
            throw new Error(t('无法显示输入法预编辑文本', 'Could not display IME composition'));
          }
          this.lastPreedit = bounds;
        }
      }
      if (!this.stopped && this.shown && !this.hidden && this.grid?.nativeViewport && !this.useLocalHistory()) {
        const {baseY, viewportY, cursorX, cursorY} = this.term.buffer.active;
        const offset = Math.max(0, baseY - viewportY);
        // The DOM renderer omits the cursor when a TUI explicitly hides it.
        const caret = offset === 0 && !this.lastPreedit && !this.term.options.disableStdin && document.hasFocus()
          && document.activeElement === this.term.textarea && this.screen.querySelector('.xterm-cursor')
          ? [Math.min(cursorX, this.term.cols - 1), cursorY] : null;
        const key = caret?.join(',') ?? '';
        if (offset !== this.lastOffset || key !== this.lastCaret) {
          await this.send({kind: 'viewport', id: this.id, offset, caret});
          this.lastOffset = offset;
          this.lastCaret = key;
        }
      }
      if (!this.stopped && this.shown && !this.hidden && this.grid?.selectionOverlay && !this.overlayFailed) {
        const rects = selectionRects(this.term, this.column);
        const selection = JSON.stringify(rects);
        if (selection !== this.lastSelection) {
          const ok = await this.send({kind: 'selection', id: this.id, rects}).catch(() => false);
          if (ok === true) this.lastSelection = selection;
          else this.overlayFailed = true;
        }
      }
      again = !!(this.layout && this.pending) || JSON.stringify(this.geometry()) !== key;
    } catch (err) {
      this.fail(err instanceof Error ? err.message : String(err));
    } finally {
      this.busy = false;
      if (this.stopped) this.close();
      // Hidden batches need no animation frame between IPC acknowledgements.
      else if (this.hidden && this.layout && this.pending && this.el.ariaBusy === 'true') void this.flush();
      else if (again || this.reschedule) this.schedule();
    }
  }

  private fail(reason: string) {
    if (this.stopped) return;
    this.dispose();
    this.fallback(reason);
    this.replayInitial();
    this.resume();
  }

  private close() {
    this.send({kind: 'close', id: this.id}).catch(() => {});
  }

  dispose() {
    if (this.stopped) return;
    this.stopped = true;
    this.pending = '';
    cancelAnimationFrame(this.frame);
    this.resize.disconnect();
    this.observer.disconnect();
    this.listeners.forEach(listener => listener.dispose());
    this.el.removeEventListener('focusin', this.schedule);
    this.el.removeEventListener('focusout', this.schedule);
    window.removeEventListener('focus', this.schedule);
    this.el.removeEventListener('mousedown', this.mouse, true);
    this.el.removeEventListener('wheel', this.normalizeCoords, true);
    window.removeEventListener('cmux:wheel', this.nativeWheel);
    window.removeEventListener('mousemove', this.mouse, true);
    window.removeEventListener('mouseup', this.mouse, true);
    window.removeEventListener('blur', this.endDrag);
    this.screen.style.removeProperty('transform');
    this.screen.style.removeProperty('transform-origin');
    window.removeEventListener('resize', this.schedule);
    document.removeEventListener('visibilitychange', this.schedule);
    delete this.el.dataset.renderer;
    if (!this.busy) this.close();
  }
}
