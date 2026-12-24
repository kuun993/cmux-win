// Exercise the real frontend and the Tauri initialization script in Chromium.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {test} from 'node:test';
import {chromium} from 'playwright-core';

const root = resolve(import.meta.dirname, '..');
const url = 'http://127.0.0.1:18791/?v=0.9.0';

test('desktop bridge scopes IPC to the main workbench and preserves file drops', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', err => errors.push(err.message));
  page.setDefaultTimeout(6000);
  await page.routeWebSocket('**/*', () => {});
  let clearAttempts = 0;
  await page.route('**/*', async route => {
    const request = route.request();
    const {pathname} = new URL(request.url());
    if (request.frame() === page.mainFrame()) {
      if (pathname === '/') return route.fulfill({path: join(root, 'static/index.html')});
      if (pathname.startsWith('/static/')) return route.fulfill({path: join(root, pathname)});
      if (pathname === '/api/doctor') {
        return route.fulfill({json: {checks: [], history_supported: true, restore_history: true}});
      }
      if (pathname === '/api/config' && request.method() === 'POST') {
        assert.equal(request.postDataJSON().restore_history, false);
        return route.fulfill({json: {ok: true, history_cleared: ++clearAttempts > 1}});
      }
      if (pathname.startsWith('/api/')) {
        return route.fulfill({json: {shell_profiles: [], wsl_distros: [], checks: []}});
      }
    }
    return route.fulfill({body: '<html></html>', contentType: 'text/html'});
  });
  const bridge = readFileSync(join(root, 'native/desktop/src/bridge.js'), 'utf8');
  await page.addInitScript(`
    window.calls = [];
    window.__TAURI_INTERNALS__ = {invoke: async (cmd, {nonce, action}) => {
      if (cmd !== 'desktop' || nonce !== 'fixture') throw new Error('wrong transport');
      window.calls.push(action);
      if (action.op === 'render' && action.request.kind === 'layout') return {cols: 42, rows: 10, selectionOverlay: true, nativeViewport: true, preeditClip: true};
      if (action.op === 'render' && action.request.kind === 'selection') return true;
      if (action.op === 'choose_directory') return 'C:/test project';
      if (action.op === 'toggle_maximize') window.maximized = !window.maximized;
      if (['is_maximized', 'toggle_maximize'].includes(action.op)) return {maximized: !!window.maximized};
      return true;
    }};
    ${bridge}(${JSON.stringify(url)}, 'fixture', true);
  `);
  await page.goto(url);
  await page.waitForFunction("calls.some(x => x.op === 'smoke')");
  // Edge fallback has no WebView2 settings. Suppress its browser menu without
  // swallowing the event that terminal and workbench handlers receive.
  assert.deepEqual(await page.evaluate(() => {
    const target = document.querySelector('#sidebar')!;
    let received = false;
    target.addEventListener('contextmenu', () => { received = true; }, {once:true});
    const event = new MouseEvent('contextmenu', {bubbles:true, cancelable:true, button:2});
    target.dispatchEvent(event);
    return [event.defaultPrevented, received];
  }), [true, true]);
  const controls = page.locator('#topbar #win-controls');
  assert.ok(await controls.isVisible());
  assert.equal(await controls.getByRole('button').count(), 3);
  await controls.getByRole('button', {name: '最小化'}).click();
  await controls.getByRole('button', {name: '最大化', exact: true}).click();
  await controls.getByRole('button', {name: '还原'}).click();
  assert.equal(await page.evaluate("calls.filter(x => x.op === 'minimize').length"), 1);
  assert.equal(await page.evaluate("calls.filter(x => x.op === 'toggle_maximize').length"), 2);
  assert.equal(await page.evaluate("calls.some(x => x.op === 'drag')"), false);
  // A resize initiated by Windows also changes the restore icon.
  await page.evaluate('window.maximized = true; window.dispatchEvent(new Event("resize"))');
  await controls.getByRole('button', {name: '还原'}).waitFor();
  await page.locator('#active-title').dblclick();
  await controls.getByRole('button', {name: '最大化', exact: true}).waitFor();
  assert.equal(await page.evaluate("calls.filter(x => x.op === 'drag').length"), 1);
  assert.equal(await page.evaluate("calls.filter(x => x.op === 'toggle_maximize').length"), 3);
  await page.evaluate(() => {
    document.querySelector('#active-title')!.textContent = 'Codex · /apps/long-workspace-name';
    for (const el of document.querySelectorAll('#topbar .hidden')) el.classList.remove('hidden');
  });
  for (const width of [820, 1024, 1221, 1280, 1536]) {
    await page.setViewportSize({width, height: 720});
    assert.ok(await controls.evaluate(el => {
      const bar = el.parentElement!.getBoundingClientRect();
      const actions = el.previousElementSibling!.getBoundingClientRect();
      const buttons = el.getBoundingClientRect();
      return buttons.left >= actions.right && buttons.right <= bar.right &&
        buttons.top >= bar.top && buttons.bottom <= bar.bottom && bar.height === 52;
    }), 'caption buttons must fit the toolbar at ' + width);
    if (width >= 1221) assert.ok(await page.locator('#active-title').evaluate(el => el.clientWidth >= 112));
  }
  await page.waitForFunction("calls.some(x => x.op === 'set_theme' && x.theme === 'dark')");
  await page.click('#btn-theme');
  await page.waitForFunction("calls.some(x => x.op === 'set_theme' && x.theme === 'light')");
  await page.click('#btn-theme');
  await page.locator('.brand').click();
  await page.locator('#first-run [data-tool=project]').click();
  await page.locator('#studio-pick').click();
  assert.equal(await page.locator('#studio-path').inputValue(), 'C:/test project');
  await page.keyboard.press('Escape');
  await page.locator('#first-run [data-tool=doctor]').click();
  const close = page.locator('#studio-doctor [data-dismiss]');
  assert.equal(await close.evaluate(e => getComputedStyle(e).backgroundColor), 'rgba(0, 0, 0, 0)');
  await page.locator('#studio-keep').uncheck();
  await page.waitForSelector('#studio-message.warning');
  await page.click('#studio-retry-clear');
  await page.getByText('已关闭保存，并已清除历史记录').waitFor();
  assert.equal(await page.locator('#studio-keep').isChecked(), false);
  assert.equal(clearAttempts, 2);
  await page.locator('#studio-hotkey').check();
  await page.locator('#studio-tray').click();
  await page.evaluate(`(() => {
    document.getElementById('browser-url').value = 'https://example.org/';
    document.getElementById('browser-external').click();
    showBrowserNotification({workspace_name: 'project', title: 'ready'});
  })()`);
  const calls = await page.evaluate<Array<{op: string; request?: {kind: string}}>>('calls');
  for (const action of [
    {op: 'open_external', url: 'https://example.org/'},
    {op: 'notify', title: 'project', message: 'ready'},
    {op: 'drag'}, {op: 'hotkey', enabled: true}, {op: 'to_tray'},
  ]) {
    assert.deepEqual(calls.find(call => call.op === action.op), action);
  }
  assert.ok(!calls.some(call => call.op === 'close'));
  const englishTray = await page.evaluate(`(async () => {
    document.documentElement.lang = 'en';
    await window.cmuxDesktop.api.to_tray();
    document.documentElement.lang = 'zh-CN';
    return calls.at(-1);
  })()`);
  assert.deepEqual(englishTray, {op: 'to_tray', english: true});
  await controls.getByRole('button', {name: '关闭窗口'}).click();
  assert.equal(await page.evaluate("calls.filter(x => x.op === 'close').length"), 1);
  assert.deepEqual(calls.filter(c => c.op === 'render').map(c => c.request?.kind),
    ['layout', 'output', 'viewport', 'viewport', 'selection', 'selection', 'preedit', 'preedit', 'hide', 'close']);
  assert.deepEqual(calls.filter(c => c.request?.kind === 'preedit').map(c => c.request), [
    {kind: 'preedit', id: 0, rect: [8, 4, 36, 18]}, {kind: 'preedit', id: 0, rect: null},
  ]);

  await page.evaluate(() => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['test'], 'sample.txt'));
    window.dispatchEvent(new DragEvent('dragenter', {dataTransfer}));
  });
  assert.ok(await page.locator('#drop-overlay').isVisible());

  const frame = await (await page.locator('#browser-frame').elementHandle()).contentFrame();
  assert.ok(frame);
  const other = url.replace('18791', '18792');
  for (const target of [url, other]) {
    await frame.goto(target);
    assert.equal(await frame.evaluate('!!window.cmuxDesktop'), false);
    assert.ok(await frame.evaluate('(() => {try {return !parent.cmuxDesktop} catch {return true}})()'));
  }
  await page.click('#btn-shutdown');
  await page.click('#dialog-confirm');
  await page.waitForFunction("calls.filter(x => x.op === 'close').length === 2");
  for (const target of [other, url + '&other=1']) {
    await page.goto(target);
    assert.equal(await page.evaluate('!!window.cmuxDesktop'), false);
    assert.ok(await controls.isHidden());
  }
  assert.deepEqual(errors, []);
});
