import {api} from './protocol.ts';
import {t} from './i18n.ts';
import {renderReply} from './codex-markdown.ts';
import type {Terminal} from '@xterm/xterm';

// ConPTY can replace the screen without emitting scrollable rows. Keep these
// messages separate from VT output, so cursor addresses and live input survive.
export class CodexHistory {
  private readonly root = document.createElement('section');
  private readonly list = document.createElement('div');
  private readonly more = document.createElement('button');
  private readonly status = document.createElement('span');
  private readonly abort = new AbortController();
  private cursor: string | null = null;
  private readonly earlier = t('更早的消息', 'Earlier messages');

  constructor(private tid: string, private thread: string, private term: Terminal,
    host: HTMLElement, close: () => void, fromWheel: boolean, private openLink: (uri: string) => void) {
    const bar = document.createElement('div');
    const back = document.createElement('button');
    this.root.className = 'codex-history';
    this.root.ariaLabel = t('Codex 会话记录', 'Codex conversation');
    this.root.style.fontSize = (term.options.fontSize ?? 14) + 'px';
    this.more.className = back.className = 'btn subtle small';
    this.more.textContent = this.earlier;
    this.more.onclick = () => void this.load(false);
    this.status.setAttribute('role', 'status');
    back.textContent = t('返回终端 · Esc', 'Back to terminal · Esc');
    back.onclick = close;
    bar.append(this.more, this.status, back);
    this.list.tabIndex = 0;
    this.list.className = 'codex-history-scroll';
    this.list.addEventListener('wheel', event => {
      if (event.deltaY < 0 && !event.ctrlKey && this.list.scrollTop <= 0 && !this.more.disabled) {
        event.preventDefault();
        void this.load(false);
      }
    }, {passive:false});
    this.root.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    });
    this.root.append(bar, this.list);
    host.append(this.root);
    if (term.element) term.element.inert = true;
    this.focus();
    void this.load(fromWheel);
  }

  focus() { this.list.focus({preventScroll:true}); }

  dispose() {
    this.abort.abort();
    this.root.remove();
    if (this.term.element) this.term.element.inert = false;
  }

  // A long terminal buffer may already contain several pages. Don't jump
  // back to the latest reply on a wheel gesture at the top of that buffer.
  private positionAtBoundary() {
    const {list, term} = this;
    const buffer = term.buffer.active;
    const lineHeight = term.element!.clientHeight / term.rows;
    const reveal = lineHeight * 4;
    if (buffer.baseY) {
      const messages = Array.from(list.querySelectorAll('.history-content'), body => ({
        body, text:body.textContent ?? '',
      }));
      for (let i = 0; i < Math.min(term.rows, 12); i++) {
        const sample = buffer.getLine(i)?.translateToString(true).trim().replace(/^[›•] +/, '');
        if (!sample || sample.length < 8 || !/[\p{L}\p{N}]/u.test(sample)) continue;
        const matches = messages.filter(message => message.text.includes(sample));
        if (matches.length !== 1) continue;
        // A terminal row can span several inline elements in a formatted reply.
        const {body, text} = matches[0];
        let offset = text.indexOf(sample);
        const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const length = (node as Text).length;
          if (offset >= length) {
            offset -= length;
            continue;
          }
          const range = document.createRange();
          range.setStart(node, offset);
          range.setEnd(node, offset + 1);
          list.scrollTop = range.getBoundingClientRect().top - list.getBoundingClientRect().top - reveal;
          return;
        }
      }
    }
    list.scrollTop = list.scrollHeight - list.clientHeight - buffer.baseY * lineHeight - reveal;
  }

  private async load(fromWheel: boolean) {
    const first = !this.cursor;
    this.more.disabled = true;
    this.status.textContent = t('正在读取会话…', 'Loading conversation…');
    try {
      const page = await api(`/api/terminals/${encodeURIComponent(this.tid)}/codex-history`, {
        method:'POST', body:{thread_id:this.thread, cursor:this.cursor}, signal:this.abort.signal,
      });
      if (this.abort.signal.aborted) return;
      const fragment = document.createDocumentFragment();
      for (const message of page.messages) {
        const row = document.createElement('article');
        const label = document.createElement('strong');
        row.className = message.role;
        label.textContent = message.role === 'user' ? t('你', 'You') : 'Codex';
        const body = document.createElement('div');
        body.className = 'history-content';
        if (message.role === 'assistant') {
          body.classList.add('markdown-body');
          renderReply(body, message.text, this.openLink);
        }
        else body.textContent = message.text;
        row.append(label, body);
        fragment.append(row);
      }
      const list = this.list;
      const height = list.scrollHeight;
      const top = list.scrollTop;
      list.prepend(fragment);
      if (!first) list.scrollTop = top + list.scrollHeight - height;
      else if (fromWheel) this.positionAtBoundary();
      else list.scrollTop = list.scrollHeight;
      this.more.textContent = this.earlier;
      this.more.disabled = !page.cursor || this.cursor === page.cursor;
      this.cursor = page.cursor;
      this.status.textContent = list.childElementCount
        ? t('会话记录 · 只读', 'Conversation · Read only')
        : t('暂无文字消息', 'No text messages');
    } catch {
      if (this.abort.signal.aborted) return;
      this.more.disabled = false;
      this.more.textContent = t('重试', 'Retry');
      this.status.textContent = t('读取失败，可返回终端按 Ctrl+T 查看', 'Unavailable. Try Ctrl+T in the terminal.');
    }
  }
}
