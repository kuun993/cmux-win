import { randomBytes } from 'node:crypto';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { HttpError, Serial, type Fields } from './common.ts';

const viewActions = new Set([
  'list', 'frame', 'verify', 'open', 'close', 'pause', 'resume',
  'point', 'key', 'text', 'wheel', 'reload', 'back', 'forward',
]);
const viewKeys = new Set([
  'Enter', 'Escape', 'Backspace', 'Tab', 'Delete', 'ArrowLeft', 'ArrowUp', 'ArrowDown',
  'ArrowRight', 'Home', 'End', 'PageDown', 'PageUp', 'Control+a', 'Shift+Tab',
]);
type Source = 'cli' | 'desktop' | 'task';

function checkedUrl(value: unknown) {
  const url = typeof value === 'string' && URL.parse(value);
  if (!url || !/^https?:\/\/[^/@\\?#]+(?:[/?#]|$)/i.test(String(value))
      || !url.hostname || url.port === '0' || url.username || url.password) {
    throw new Error('Use an HTTP(S) URL without embedded credentials.');
  }
  return url;
}

function stringValue(value: unknown) {
  if (typeof value !== 'string') throw new Error('Expected a string.');
  return value;
}

function locator(page: Page, value: unknown) {
  const target = stringValue(value);
  return /^@(?:f\d+)?e\d+$/.test(target) ? page.getByRef(target.slice(1)) : page.locator(target);
}

async function metadata(page: Page) {
  return { url: page.url(), title: await page.title(), ready_state: await page.evaluate<string>('document.readyState') };
}

async function navigate(page: Page, action: string, data: Fields) {
  const response = await (action === 'goto' ? page.goto(checkedUrl(data.url).href)
    : action === 'back' ? page.goBack() : action === 'forward' ? page.goForward() : page.reload());
  if (response && response.status() >= 400) throw new Error('Navigation failed with HTTP ' + response.status() + '.');
  return { ...await metadata(page), http_status: response?.status() ?? null };
}

async function manualInput(page: Page, action: string, data: Fields) {
  if (action === 'text') {
    const text = stringValue(data.text);
    if (!text || Array.from(text).length > 8192) throw new Error('请输入 1 至 8192 个字符');
    return page.keyboard.insertText(text);
  }
  if (action === 'key') {
    const key = stringValue(data.key);
    if (!viewKeys.has(key)) throw new Error('不支持此按键');
    return page.keyboard.press(key);
  }
  const { x, y } = data;
  const size = page.viewportSize();
  if (!size || typeof x !== 'number' || typeof y !== 'number'
      || !(0 <= x && x < size.width && 0 <= y && y < size.height)) {
    throw new Error('请点击页面内的位置');
  }
  if (action === 'point') return page.mouse.click(x, y);
  if (typeof data.delta !== 'number' || !Number.isFinite(data.delta)) throw new Error('滚动距离无效');
  await page.mouse.move(x, y);
  return page.mouse.wheel(0, Math.max(-2000, Math.min(2000, Math.trunc(data.delta))));
}

async function launch() {
  const { chromium } = await import('playwright-core');
  const windows = process.platform === 'win32';
  if (windows) {
    try {
      return await chromium.launch({ channel: 'msedge', headless: true, chromiumSandbox: true });
    } catch {
      // Managed Windows accounts may not have a usable Edge instance.
    }
  }
  try {
    return await chromium.launch({
      headless: true, chromiumSandbox: windows, executablePath: process.env.CMUX_WIN_CHROMIUM || undefined,
    });
  } catch {
    throw new Error("Cannot launch a browser. Install Microsoft Edge or run 'npx playwright-core install chromium'.");
  }
}

class Surface {
  page: Page;
  source: Source;
  workspaceId: unknown;
  taskId: unknown;
  profileId: unknown;
  httpStatus: number | null = null;
  paused = false;
  generation = 0;
  queue = new Serial();
  actions = ['open'];

  constructor(page: Page, source: Source, data: Fields) {
    this.page = page;
    this.source = source;
    this.workspaceId = data.workspace_id ?? null;
    this.taskId = data.task_id ?? null;
    this.profileId = data.profile_id ?? null;
    page.on('response', response => {
      if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) {
        this.httpStatus = response.status();
      }
    });
  }

  info(surface: string) {
    return {
      surface, url: this.page.url(), source: this.source, workspace_id: this.workspaceId,
      task_id: this.taskId, profile_id: this.profileId, http_status: this.httpStatus,
      paused: this.paused, busy: this.queue.busy, actions: this.actions.slice(),
    };
  }
}

async function command(page: Page, surface: string, action: string, data: Fields) {
  const result: Fields = { surface };
  switch (action) {
    case 'goto': case 'back': case 'forward': case 'reload':
      Object.assign(result, await navigate(page, action, data));
      break;
    case 'snapshot':
      Object.assign(result, await metadata(page));
      result.snapshot = await page.ariaSnapshot({ mode: 'ai' });
      break;
    case 'click': case 'dblclick': case 'hover': case 'focus': case 'check': case 'uncheck':
      await locator(page, data.target)[action]();
      break;
    case 'fill': await locator(page, data.target).fill(stringValue(data.value)); break;
    case 'type': await locator(page, data.target).pressSequentially(stringValue(data.value)); break;
    case 'select': await locator(page, data.target).selectOption(stringValue(data.value)); break;
    case 'press': await page.keyboard.press(stringValue(data.key)); break;
    case 'wait':
      if (data.target) await locator(page, data.target).waitFor({ state: 'visible' });
      else if (data.text) await page.getByText(stringValue(data.text)).first().waitFor({ state: 'visible' });
      else await page.waitForLoadState();
      break;
    case 'eval':
      result.result = await page.evaluate(stringValue(data.expression)) ?? null;
      // Reject non-JSON values here, before writing to the shared RPC stream.
      JSON.stringify(result.result, (_, value) => {
        if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Invalid JSON number.');
        return value;
      });
      break;
    case 'screenshot':
      result.png = (await page.screenshot({ type: 'png', fullPage: Boolean(data.full_page) })).toString('base64');
      break;
    case 'url': break;
    default: throw new Error('Unknown browser action.');
  }
  result.url = page.url();
  return result;
}

async function bounded<T>(run: (signal: AbortSignal) => Promise<T>, cancel?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(30_000);
  const signal = cancel ? AbortSignal.any([timeout, cancel]) : timeout;
  signal.throwIfAborted();
  let reject!: (error: Error) => void;
  const promise = new Promise<never>((_, fail) => { reject = fail; });
  const onAbort = () => reject(new HttpError(504, 'Browser command timed out.'));
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([run(signal), promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export class BrowserSessions {
  private browser?: Browser;
  private pages = new Map<string, Surface>();
  private lifecycle = new Serial();
  private stopping = false;
  private waiters = new Set<() => void>();

  private notify() {
    for (const wake of this.waiters) wake();
  }

  private async stop() {
    const browser = this.browser;
    this.browser = undefined;
    this.pages.clear();
    this.notify();
    await browser?.close();
  }

  async shutdown() {
    this.stopping = true;
    await this.stop();
  }

  private async close(surface: string) {
    return this.lifecycle.run(async () => {
      const entry = this.pages.get(surface);
      if (entry) {
        this.pages.delete(surface);
        this.notify();
        try {
          await entry.page.context().close();
        } finally {
          if (this.pages.size === 0) await this.stop();
        }
      }
      return { surface, closed: true };
    });
  }

  async openTask(url: string, workspace_id: string | null, task_id: string, signal: AbortSignal) {
    if (!['127.0.0.1', 'localhost', '0.0.0.0', '[::1]'].includes(checkedUrl(url).hostname)) {
      throw new Error('任务浏览器仅接受本机开发地址');
    }
    return bounded(abort => this.open({ url, workspace_id, task_id }, 'task', abort), signal);
  }

  private async open(data: Fields, source: Source, signal: AbortSignal) {
    checkedUrl(data.url);
    const surface = 'surface:' + randomBytes(6).readUIntBE(0, 6);
    // Serialize context creation/disposal only. Close can interrupt a stalled navigation.
    const entry = await this.lifecycle.run(async () => {
      signal.throwIfAborted();
      if (this.stopping) throw new Error('cmux-win is stopping.');
      if (this.browser && !this.browser.isConnected()) await this.stop();
      let context: BrowserContext | undefined;
      try {
        this.browser ??= await launch();
        context = await this.browser.newContext({ acceptDownloads: false });
        const page = await context.newPage();
        signal.throwIfAborted();
        if (this.stopping) throw new Error('cmux-win is stopping.');
        page.setDefaultTimeout(5000);
        page.setDefaultNavigationTimeout(15000);
        const next = new Surface(page, source, data);
        this.pages.set(surface, next);
        this.notify();
        return next;
      } catch (e) {
        await context?.close();
        if (this.pages.size === 0) await this.stop();
        throw e;
      }
    });
    const abort = () => { void this.close(surface).catch(() => {}); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      return await entry.queue.run(async () => {
        signal.throwIfAborted();
        return { surface, ...await navigate(entry.page, 'goto', data) };
      });
    } catch (error) {
      await this.close(surface);
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  async handle(data: Fields, view: boolean) {
    const action = stringValue(data.action);
    if (this.stopping) throw new Error('cmux-win is stopping.');
    if (view && !viewActions.has(action)) throw new HttpError(403, '不支持该操作');
    return bounded(async signal => {
      if (action === 'list') {
        for (const [id, entry] of this.pages) if (entry.page.isClosed()) await this.close(id);
        if (view && JSON.stringify(data.known) === JSON.stringify([...this.pages.keys()])) {
          await new Promise<void>(resolve => {
            const wake = () => {
              this.waiters.delete(wake);
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(wake, 10_000);
            this.waiters.add(wake);
          });
        }
        return { surfaces: [...this.pages].map(([key, item]) => item.info(key)) };
      }
      if (action === 'open') return this.open(data, view ? 'desktop' : 'cli', signal);

      const surface = !view && !('surface' in data)
        ? [...this.pages].reverse().find(([, entry]) => entry.source === 'cli')?.[0]
        : data.surface;
      const entry = typeof surface === 'string' && this.pages.get(surface);
      if (!entry || typeof surface !== 'string') {
        throw new Error("Unknown browser surface. Use 'browser open URL' or 'browser list'.");
      }
      const { page, generation } = entry;
      if (view) {
        if (action === 'frame') {
          const jpeg = await page.screenshot({ type: 'jpeg', quality: 78, timeout: 2500 });
          return { ...entry.info(surface), jpeg: jpeg.toString('base64') };
        }
        if (action === 'verify') return { ...entry.info(surface), ...await metadata(page) };
        if (action === 'close') return this.close(surface);
        if (action === 'pause' || action === 'resume') {
          entry.paused = action === 'pause';
          entry.generation++;
          return entry.info(surface);
        }
      }

      // A takeover invalidates queued inputs while allowing the current action to finish.
      if (view !== entry.paused) throw new Error(view ? '请先人工接管' : 'Automation paused by the user.');
      return entry.queue.run(async () => {
        signal.throwIfAborted();
        if (this.pages.get(surface) !== entry || generation !== entry.generation) {
          throw new Error('Browser surface closed or control changed.');
        }
        if (action === 'close') return this.close(surface);
        if (view && ['point', 'key', 'text', 'wheel'].includes(action)) {
          await manualInput(page, action, data);
          return { surface };
        }
        if (action === 'goto') entry.profileId = data.profile_id ?? null;
        entry.actions = [...entry.actions.slice(-4), action];
        return command(page, surface, action, data);
      });
    });
  }
}
