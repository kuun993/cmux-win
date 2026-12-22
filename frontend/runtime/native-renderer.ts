import type {ITheme, Terminal} from '@xterm/xterm';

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
  private stopped = false;
  private busy = false;
  private frame = 0;
  private layout = '';
  private shown = false;
  private observer: MutationObserver;
  private resize: ResizeObserver;
  private listeners: {dispose(): void}[] = [];
  private send: Render;
  private el: HTMLElement;
  private term: Terminal;
  private fallback: (reason: string) => void;

  static attach(el: HTMLElement, term: Terminal, fallback: (reason: string) => void) {
    const mode = rendererMode();
    if (mode === 'xterm') return;
    const render = bridge();
    if (render) return new NativeLayer(el, term, render, fallback);
    if (mode === 'windows') fallback('当前窗口不支持原生控件，请使用新版 Windows 桌面端');
  }

  private constructor(el: HTMLElement, term: Terminal, send: Render, fallback: (reason: string) => void) {
    this.el = el;
    this.term = term;
    this.send = send;
    this.fallback = fallback;
    this.resize = new ResizeObserver(this.schedule);
    this.resize.observe(el);
    this.observer = new MutationObserver(changes => {
      if (changes.some(c => c.target instanceof Element && !c.target.closest('.xterm'))) this.schedule();
    });
    this.observer.observe(document.body, {attributes: true, subtree: true, childList: true,
      attributeFilter: ['class', 'open', 'hidden', 'style']});
    this.listeners = [term.onScroll(this.schedule), term.onSelectionChange(this.schedule)];
    window.addEventListener('resize', this.schedule);
    document.addEventListener('visibilitychange', this.schedule);
    this.schedule();
  }

  write(bytes: Uint8Array) {
    this.pending += this.decoder.decode(bytes, {stream: true});
    // Bound queued work even when WebView2 is suspended in the tray.
    if (this.pending.length > 2 * 1024 * 1024) this.fail('输出过快');
    else this.schedule();
  }

  schedule = () => {
    if (this.stopped || this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      if (!this.busy) void this.flush();
    });
  };

  private geometry() {
    const {el, term} = this;
    const r = el.getBoundingClientRect();
    const ratio = devicePixelRatio;
    if (!el.isConnected || document.hidden || r.width < 48 || r.height < 32 ||
        r.left < 0 || r.top < 0 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1 ||
        document.querySelector(overlays) || term.hasSelection() ||
        term.buffer.active.viewportY < term.buffer.active.baseY) return;
    const x = Math.ceil(r.left * ratio), y = Math.ceil(r.top * ratio);
    return {x, y, width: Math.floor(r.right * ratio) - x, height: Math.floor(r.bottom * ratio) - y,
      dpi: Math.round(96 * ratio), font: Math.round((term.options.fontSize || 14) * .75),
      palette: palette(term.options.theme || {})};
  }

  // Serialize layout, output and disposal. A late response for an old pane
  // can never resize the new view or resurrect a disposed HWND.
  private async flush() {
    this.busy = true;
    let again = false;
    try {
      const layout = this.geometry();
      const key = JSON.stringify(layout);
      if (!layout && this.shown) {
        await this.send({kind: 'hide', id: this.id});
        this.shown = false;
        delete this.el.dataset.renderer;
      } else if (layout && (!this.shown || key !== this.layout)) {
        const grid = await this.send({kind: 'layout', id: this.id, layout}) as {cols: number; rows: number};
        if (this.stopped) return;
        if (!Number.isInteger(grid?.cols) || !Number.isInteger(grid?.rows) ||
            grid.cols < 2 || grid.cols > 32767 || grid.rows < 1 || grid.rows > 32767) {
          throw new Error('原生控件未返回有效尺寸');
        }
        this.layout = key;
        this.shown = true;
        this.term.resize(grid.cols, grid.rows);
        this.el.dataset.renderer = 'windows';
      }
      if (this.layout && this.pending && !this.stopped) {
        let end = Math.min(this.pending.length, 120000);
        if (/[\uD800-\uDBFF]/.test(this.pending[end - 1])) end--;
        const data = this.pending.slice(0, end);
        this.pending = this.pending.slice(end);
        await this.send({kind: 'output', id: this.id, data});
      }
      again = !!(this.layout && this.pending) || JSON.stringify(this.geometry()) !== key;
    } catch (err) {
      this.fail(err instanceof Error ? err.message : String(err));
    } finally {
      this.busy = false;
      if (this.stopped) this.close();
      else if (again) this.schedule();
    }
  }

  private fail(reason: string) {
    if (this.stopped) return;
    this.dispose();
    this.fallback(reason);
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
    window.removeEventListener('resize', this.schedule);
    document.removeEventListener('visibilitychange', this.schedule);
    delete this.el.dataset.renderer;
    if (!this.busy) this.close();
  }
}
