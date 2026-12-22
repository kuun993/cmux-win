import {parseInit, type TerminalInfo} from './protocol.ts';
import {Channel} from './socket.ts';
import type {ITheme, Terminal as XTerm} from '@xterm/xterm';
import type {FitAddon as Fit} from '@xterm/addon-fit';

// Use the bundled UMD assets already shipped for offline Windows installations.
declare const Terminal: typeof XTerm;
declare const FitAddon: typeof import('@xterm/addon-fit');
declare const WebLinksAddon: typeof import('@xterm/addon-web-links');

export class TerminalView {
  readonly el = document.createElement('div');
  readonly term: XTerm;
  private readonly fitAddon: Fit;
  private readonly channel: Channel;
  private lastSize = '';

  constructor(tid: string, host: HTMLElement, theme: ITheme, onInit: (terminal: TerminalInfo) => void) {
    this.el.className = 'term-view';
    host.appendChild(this.el);
    this.term = new Terminal({
      cursorBlink: true, cursorStyle: 'bar', fontSize: 13,
      fontFamily: '"Cascadia Mono", Consolas, "Courier New", monospace',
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
    this.channel = new Channel('/ws/terminal/' + encodeURIComponent(tid), {
      ready: reconnected => {
        if (reconnected) this.term.reset();
        this.lastSize = '';
        this.fit();
      },
      receive: data => {
        if (typeof data !== 'string') {
          this.term.write(new Uint8Array(data));
          return;
        }
        const init = parseInit(data, tid);
        if (init) onInit(init);
      },
    });
    this.term.onData(data => this.input(data));
    this.term.onResize(({cols, rows}) => this.resize(cols, rows));
    this.term.attachCustomKeyEventHandler(event => {
      if (!event.ctrlKey || event.type !== 'keydown' || !['=', '+', '-'].includes(event.key)) return true;
      const size = (this.term.options.fontSize ?? 13) + (event.key === '-' ? -1 : 1);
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
    this.fitAddon.fit();
    this.resize(this.term.cols, this.term.rows);
  }

  focus() { this.term.focus(); }

  dispose() {
    this.channel.dispose();
    this.term.dispose();
    this.el.remove();
  }
}
