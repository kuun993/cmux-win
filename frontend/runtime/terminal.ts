import {NativeLayer} from './native-renderer.ts';
import {parseInit, type TerminalInfo} from './protocol.ts';
import {Channel} from './socket.ts';
import type {ITheme, Terminal as XTerm} from '@xterm/xterm';
import type {FitAddon as Fit} from '@xterm/addon-fit';

// Use the bundled UMD assets already shipped for offline Windows installations.
declare const Terminal: typeof XTerm;
declare const FitAddon: typeof import('@xterm/addon-fit');
declare const WebLinksAddon: typeof import('@xterm/addon-web-links');

const defaultSize = 14;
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
  private native?: NativeLayer;

  constructor(tid: string, host: HTMLElement, theme: ITheme, onInit: (terminal: TerminalInfo) => void,
    saved?: ReadingPosition) {
    this.el.className = 'term-view';
    host.appendChild(this.el);
    this.term = new Terminal({
      cursorBlink: true, cursorStyle: 'bar', fontSize: saved?.fontSize ?? defaultSize, lineHeight: 1.2,
      fontFamily: '"Cascadia Mono", Consolas, "Microsoft YaHei UI", "Microsoft YaHei", monospace',
      scrollback: 8000, convertEol: false, allowProposedApi: true, theme,
    });
    this.fitAddon = new FitAddon.FitAddon();
    this.term.loadAddon(this.fitAddon);
    const desktop = window as Window & {cmuxDesktop?: {api?: {open_external(url: string): Promise<unknown>}}};
    const openLink = desktop.cmuxDesktop?.api?.open_external;
    this.term.loadAddon(new WebLinksAddon.WebLinksAddon(openLink ? (_event, uri) => {
      if (/^https?:\/\//i.test(uri)) void openLink(uri);
    } : undefined));
    this.term.open(this.el);
    const attach = () => NativeLayer.attach(this.el, this.term, reason => {
      this.native = undefined;
      this.el.dataset.renderer = 'fallback';
      window.dispatchEvent(new CustomEvent('cmux-renderer-error', {detail: reason}));
      this.fit();
    });
    this.native = attach();
    let restoreLine = saved?.line;
    this.channel = new Channel('/ws/terminal/' + encodeURIComponent(tid), {
      ready: reconnected => {
        if (reconnected) {
          this.native?.dispose();
          this.term.reset();
          this.native = attach();
        }
        this.lastSize = '';
        this.fit();
      },
      receive: data => {
        if (typeof data !== 'string') {
          // The service sends buffered output as the first binary frame on attach.
          const line = restoreLine;
          restoreLine = null;
          const bytes = new Uint8Array(data);
          this.native?.write(bytes);
          this.term.write(bytes, line == null ? undefined : () => this.term.scrollToLine(line));
          return;
        }
        const init = parseInit(data, tid);
        if (init) onInit(init);
      },
    });
    this.term.onData(data => this.input(data));
    this.term.onResize(({cols, rows}) => this.resize(cols, rows));
    this.term.attachCustomKeyEventHandler(event => {
      if (!event.ctrlKey || event.altKey || event.type !== 'keydown' || !['=', '+', '-', '0'].includes(event.key)) return true;
      event.preventDefault();
      const size = event.key === '0' ? defaultSize : (this.term.options.fontSize ?? defaultSize) + (event.key === '-' ? -1 : 1);
      this.term.options.fontSize = Math.max(10, Math.min(24, size));
      this.fit();
      return false;
    });
  }

  private resize(cols: number, rows: number) {
    const next = cols + 'x' + rows;
    if (next !== this.lastSize && this.channel.send({type: 'resize', cols, rows})) this.lastSize = next;
  }

  input(data: string) { return this.channel.send({type: 'input', data}); }

  fit() {
    if (!this.el.isConnected || !this.el.clientWidth || !this.el.clientHeight) return;
    if (this.native) this.native.schedule();
    if (!this.native || this.el.dataset.renderer !== 'windows') this.fitAddon.fit();
    this.resize(this.term.cols, this.term.rows);
  }

  focus() { this.term.focus(); }

  readingPosition(): ReadingPosition {
    const {viewportY, baseY} = this.term.buffer.active;
    return {fontSize: this.term.options.fontSize ?? defaultSize, line: viewportY < baseY ? viewportY : null};
  }

  dispose() {
    this.native?.dispose();
    this.channel.dispose();
    this.term.dispose();
    this.el.remove();
  }
}
