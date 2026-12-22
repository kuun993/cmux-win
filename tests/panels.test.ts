import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { chromium } from 'playwright-core';
import { start, waitFor } from './harness.ts';

const options = {
  skip: process.env.CMUX_WIN_BROWSER_TEST !== '1' && process.env.CMUX_BROWSER_TEST !== '1',
  timeout: 60000,
};

async function desktop(t: TestContext, agent?: string) {
  // Spawn only the local fixture when the task panel requests a Codex process.
  const original = { ...process.env };
  if (agent) {
    process.env.CMUX_WIN_CODEX_JS = agent;
    process.env.CMUX_WIN_NODE = process.execPath;
  }
  const app = await start(t).finally(() => {
    for (const key of ['CMUX_WIN_CODEX_JS', 'CMUX_WIN_NODE']) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  });
  const browser = await chromium.launch();
  t.after(async () => browser.close());
  const page = await browser.newPage({ viewport: { width: 1050, height: 730 } });
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(9000);
  await page.goto(app.url);
  await page.waitForFunction('window.workspaceTasks && window.workspaceFiles');
  return { ...app, page, errors };
}

async function repository(data: string) {
  const repo = join(data, '项目 源');
  await mkdir(repo);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null',
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo });
  git('init', '-q', '-b', 'main');
  await writeFile(join(repo, 'index.txt'), 'old\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  return repo;
}

const updateStatus = {
  installed: true, version: '1.0.0', current: '1.0.0', install_dir: 'C:/Program Files/cmux-win',
  channel: 'stable', automatic: false, manual_only: false, report: '上次结果 <b>测试</b>',
};

test('settings preserve edits and install only the checked version after confirmation', options, async t => {
  const { page, errors } = await desktop(t);
  const status = { ...updateStatus };
  const calls: unknown[] = [];
  const available = '1.2.0-preview';
  await page.route('**/api/update', route => {
    const req = route.request();
    if (req.method() === 'GET') return route.fulfill({ json: status });
    const body = req.postDataJSON();
    calls.push(body);
    switch (body.action) {
      case 'channel': status.channel = body.channel; break;
      case 'enable': status.automatic = true; break;
      case 'disable': status.automatic = false; break;
      case 'check': return route.fulfill({ json: { ...status, available, report: '发现可用更新 ' + available } });
      case 'install': status.current = '1.2.0'; break;
    }
    return route.fulfill({ json: status });
  });

  await page.click('#btn-config');
  const field = page.locator('#config-form [data-key=remote_host]');
  await field.fill('unsaved.example');
  await page.getByRole('button', { name: '版本与更新' }).click();
  const updates = page.locator('#config-updates');
  await updates.getByText(updateStatus.report, { exact: false }).waitFor();
  assert.equal(await updates.locator('b').count(), 0);
  assert.match(await updates.innerText(), /C:\/Program Files\/cmux-win/);
  assert.match(await updates.innerText(), /卸载/);
  const automatic = updates.getByLabel('自动检查并安装更新');
  await automatic.click();
  await updates.getByText('已开启自动更新。').waitFor();
  assert.ok(await automatic.isChecked());
  await automatic.click();
  await updates.getByText('已关闭自动更新。').waitFor();
  assert.ok(!await automatic.isChecked());
  await updates.getByLabel('更新通道').selectOption('preview');
  await updates.getByText(/已切换到预览版/).waitFor();
  await updates.getByRole('button', { name: '检查更新' }).click();
  await updates.getByText('发现可用更新 ' + available).waitFor();
  const install = updates.getByRole('button', { name: '下载并安装' });
  await install.click();
  await page.waitForSelector('#dialog-cancel:focus');
  assert.ok((await page.innerText('#dialog-title')).includes(available));
  await page.keyboard.press('Escape');
  await page.waitForSelector('#modal-dialog', { state: 'hidden' });
  assert.deepEqual(calls, [{ action: 'enable' }, { action: 'disable' },
    { action: 'channel', channel: 'preview' }, { action: 'check' }]);
  await install.click();
  await page.click('#dialog-confirm');
  await updates.getByText(/请先保存工作.*停止服务.*重新打开/).waitFor();
  assert.equal(calls.length, 5);
  assert.deepEqual(calls.at(-1), { action: 'install', version: available });
  assert.deepEqual(await updates.locator('.update-versions strong').allTextContents(), ['1.0.0', '1.2.0']);
  assert.equal(await install.count(), 0);
  assert.ok(await updates.getByRole('button', { name: '检查更新' }).isDisabled());
  await updates.getByRole('button', { name: '返回配置' }).click();
  assert.equal(await field.inputValue(), 'unsaved.example');
  assert.deepEqual(errors, []);
});

test('update settings limit source builds and send test builds to the official releases page', options, async t => {
  const { page, errors } = await desktop(t);
  let source = true;
  let failRead = true;
  let failCheck = true;
  const calls: unknown[] = [];
  await page.route('**/api/update', route => {
    const req = route.request();
    if (source) return route.fulfill({ json: { ...updateStatus, installed: false, current: '', install_dir: null } });
    if (failRead) {
      failRead = false;
      return route.fulfill({ status: 503, json: { error: '暂时不可用' } });
    }
    const status = { ...updateStatus, manual_only: true, install_dir: 'C:/' + 'a'.repeat(150) };
    if (req.method() === 'GET') return route.fulfill({ json: status });
    const body = req.postDataJSON();
    calls.push(body);
    if (body.action === 'channel') return route.fulfill({ json: { ...status, channel: body.channel } });
    if (failCheck) {
      failCheck = false;
      return route.fulfill({ status: 400, json: { error: '网络错误 <b>请重试</b>' } });
    }
    return route.fulfill({ json: { ...status, channel: 'preview', available: '1.1.0-preview', report: '' } });
  });
  await page.click('#btn-config');
  const entry = page.getByRole('button', { name: '版本与更新' });
  await entry.click();
  const updates = page.locator('#config-updates');
  await updates.getByText(/当前为源码版/).waitFor();
  const check = updates.getByRole('button', { name: '检查更新' });
  const automatic = updates.getByLabel('自动检查并安装更新');
  const channel = updates.getByLabel('更新通道');
  assert.ok(await check.isDisabled() && await automatic.isDisabled() && await channel.isDisabled());
  const releases = 'https://github.com/kuun993/cmux-win/releases';
  assert.equal(await updates.getByRole('link', { name: '官方发布页' }).getAttribute('href'), releases);
  await page.keyboard.press('Escape');
  source = false;
  await entry.click();
  await updates.getByText(/暂时不可用/).waitFor();
  assert.equal(await check.count(), 0);
  await updates.getByRole('button', { name: '重新读取' }).click();
  await updates.getByText(/临时公钥/).waitFor();
  assert.ok(await automatic.isDisabled());
  await channel.selectOption('preview');
  await updates.getByText(/已切换到预览版/).waitFor();
  await check.click();
  await updates.getByRole('alert').filter({ hasText: /网络错误/ }).waitFor();
  assert.equal(await updates.locator('b').count(), 0);
  await check.click();
  await updates.getByText('发现新版本 1.1.0-preview').waitFor();
  assert.equal(await updates.getByRole('button', { name: '下载并安装' }).count(), 0);
  await page.setViewportSize({ width: 390, height: 540 });
  for (const theme of ['light', 'dark']) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    assert.ok(await updates.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  }
  await page.evaluate('window.cmuxDesktop={api:{open_external:async url=>{window.openedUrl=url;return true}}}');
  await updates.getByRole('link', { name: '前往发布页手动下载' }).click();
  assert.equal(await page.evaluate('window.openedUrl'), releases);
  assert.deepEqual(calls, [{ action: 'channel', channel: 'preview' }, { action: 'check' }, { action: 'check' }]);
  assert.deepEqual(errors, []);
});

test('desktop task creation, live feedback, escaped diff and review cancellation through Rust', options, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'cmux-agent-'));
  t.after(() => rm(folder, { force: true, recursive: true }));
  const agent = join(folder, 'local-agent.cjs');
  await writeFile(agent, [
    'require("node:fs").writeFileSync("index.txt", "<b>new</b>\\n");',
    'process.stdin.resume();',
  ].join('\n'));
  const { page, data, api, errors } = await desktop(t, agent);
  const repo = await repository(data);
  await page.evaluate('window.cmuxDesktop={api:{choose_directory:async()=> ' + JSON.stringify(repo) + '}}');
  await page.evaluate('workspaceTasks.open({create:true,repo:"D:/项目 1",prompt:"Edit <b>x</b>"})');
  assert.equal(await page.inputValue('#task-prompt'), 'Edit <b>x</b>');
  assert.equal(await page.evaluate('document.activeElement.id'), 'task-prompt');
  await page.click('[data-do=browse]');
  await waitFor(async () => (await page.inputValue('#task-repo')) === repo);
  await page.click('[data-do=add]');
  await page.fill('.task-job:last-child input', '第二项');
  await page.selectOption('.task-job:last-child select', 'manual');
  await page.click('.task-job:first-child [data-do=remove]');
  assert.equal(await page.inputValue('.task-job input'), '第二项');
  assert.equal(await page.inputValue('.task-job select'), 'manual');
  await page.fill('.task-job input', '');
  await page.selectOption('.task-job select', 'codex');
  await page.click('#task-create button[type=submit]');
  await page.waitForSelector('#task-main .task-prompt');
  const [task] = (await api('tasks')).tasks;
  assert.equal(task.prompt, 'Edit <b>x</b>');
  assert.ok(task.alive, task.detail);
  await waitFor(async () => (await readFile(join(task.path, 'index.txt'), 'utf8')).includes('new'));
  await api('tasks/' + task.id + '/state', { state: 'review' });
  await page.waitForSelector('#task-main .task-pill[data-status=review]');
  await page.click('[data-do=diff]');
  await page.waitForSelector('#task-diff pre');
  const diff = await page.textContent('#task-diff pre');
  assert.match(diff!, /\+<b>new<\/b>/);
  assert.equal(await page.locator('#task-diff b, .task-prompt b').count(), 0);
  await page.selectOption('#task-state', 'accepted');
  await page.fill('#task-feedback', 'review draft');
  await page.locator('#task-feedback').evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(1, 4));
  await api('tasks/' + task.id + '/state', { state: 'waiting' });
  await page.waitForSelector('#task-main .task-pill[data-status=waiting]');
  assert.deepEqual(await page.evaluate(() => {
    const el = document.activeElement as HTMLTextAreaElement;
    return [el.id, el.value, el.selectionStart, el.selectionEnd];
  }), ['task-feedback', 'review draft', 1, 4]);
  assert.equal(await page.inputValue('#task-state'), 'accepted');
  assert.equal(await page.textContent('#task-diff pre'), diff);
  const reviews: string[] = [];
  page.on('request', req => { if (req.url().endsWith('/review')) reviews.push(req.url()); });
  await page.click('[data-do=review]');
  await page.waitForSelector('#dialog-cancel:focus');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#modal-dialog', { state: 'hidden' });
  assert.equal(await page.inputValue('#task-feedback'), 'review draft');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#workspace-tasks', { state: 'hidden' });
  await page.click('[data-tool=tasks]');
  assert.equal(await page.textContent('.task-prompt'), task.prompt);
  await page.click('[data-do=stop]');
  await page.click('#dialog-confirm');
  await page.waitForSelector('#task-main .task-pill[data-status=paused]');
  await page.keyboard.press('Escape');
  await page.waitForSelector('[data-tool=tasks]:focus');
  assert.equal((await api('tasks')).tasks[0].alive, false);
  assert.deepEqual(reviews, []);
  assert.deepEqual(errors, []);
});

test('closing a pending task read cannot overwrite a reopened panel', options, async t => {
  const { page, errors } = await desktop(t);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/tasks', async route => {
    await held;
    await route.continue().catch(() => {});
  }, { times: 1 });
  const pending = page.waitForRequest('**/api/tasks');
  await page.evaluate('void (window.initial = workspaceTasks.open({create:true,prompt:"previous"}))');
  await pending;
  try {
    await page.evaluate('workspaceTasks.close()');
    await page.evaluate('Promise.all([window.initial,workspaceTasks.open({create:true,prompt:"next"})])');
  } finally {
    release();
  }
  assert.equal(await page.inputValue('#task-prompt'), 'next');
  assert.equal(await page.textContent('#task-error'), '');
  assert.deepEqual(errors, []);
});

test('desktop files preserve edits and support drag, clipboard, upload and download', options, async t => {
  const { page, data, errors } = await desktop(t);
  const left = join(data, 'left'), right = join(data, 'right');
  await Promise.all([mkdir(left), mkdir(right)]);
  const note = join(left, '文档.txt');
  await writeFile(note, 'old\r\n');
  await writeFile(join(left, 'drag.txt'), 'drag');
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.route('**/api/doctor', route => route.fulfill({ json: { home: left, wsl_distros: ['Ubuntu 24.04'] } }));
  await page.evaluate('workspaceFiles.open()');
  const source = page.locator('.wf-pane').first(), dest = page.locator('.wf-pane').last();
  await waitFor(async () => await source.getByLabel('根目录', { exact: true }).inputValue() === left);
  await dest.getByLabel('文件环境').selectOption('wsl');
  await waitFor(async () => await dest.getByLabel('WSL 发行版').inputValue() === 'Ubuntu 24.04');
  await dest.getByLabel('文件环境').selectOption('local');
  await dest.getByLabel('根目录', { exact: true }).fill(right);
  await dest.getByRole('button', { name: '打开', exact: true }).click();
  await dest.getByText('空目录').waitFor();
  await source.getByText('文档.txt', { exact: true }).click();
  const editor = page.locator('#workspace-files textarea');
  await editor.waitFor();
  assert.equal(await editor.inputValue(), 'old\n');
  await editor.fill('new\n');
  await page.keyboard.press('Control+s');
  await page.getByText('已保存', { exact: true }).waitFor();
  assert.equal(await readFile(note, 'utf8'), 'new\r\n');
  await writeFile(note, 'outside');
  await editor.fill('unsaved');
  await page.keyboard.press('Control+s');
  await page.getByText('文件已变更').waitFor();
  assert.equal(await readFile(note, 'utf8'), 'outside');
  assert.equal(await editor.inputValue(), 'unsaved');
  page.once('dialog', dialog => { void dialog.accept(); });
  await page.keyboard.press('Escape');
  await editor.waitFor({ state: 'hidden' });
  await source.getByText('drag.txt', { exact: true }).dragTo(dest.locator('.wf-list'));
  await dest.getByText('drag.txt', { exact: true }).waitFor();
  assert.equal(await readFile(join(right, 'drag.txt'), 'utf8'), 'drag');
  await source.getByText('文档.txt', { exact: true }).focus();
  await page.keyboard.press('Control+c');
  await dest.locator('.wf-list').focus();
  await page.keyboard.press('Control+v');
  await dest.getByText('文档.txt', { exact: true }).waitFor();
  assert.equal(await readFile(join(right, '文档.txt'), 'utf8'), 'outside');
  const blob = Buffer.from('\0abc');
  await dest.locator('input[type=file]').setInputFiles({ name: '测试.bin', mimeType: 'application/octet-stream', buffer: blob });
  await dest.getByText('测试.bin', { exact: true }).waitFor();
  const download = page.waitForEvent('download');
  await dest.getByRole('button', { name: '下载 测试.bin' }).click();
  assert.deepEqual(await readFile(await (await download).path()), blob);
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    const png = await new Promise<Blob>(resolve => canvas.toBlob(blob => resolve(blob!)));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
  });
  await dest.locator('.wf-list').focus();
  await page.keyboard.press('Control+v');
  const png = dest.locator('.wf-name').filter({ hasText: '.png' });
  await png.waitFor();
  assert.deepEqual((await readFile(join(right, await png.innerText()))).subarray(0, 4), Buffer.from([137, 80, 78, 71]));
  await png.click();
  await page.locator('.wf-view img').waitFor();
  await page.getByRole('button', { name: '复制图片' }).click();
  await page.getByText('已复制图片到系统剪贴板').waitFor();
  await page.keyboard.press('Escape');
  for (const width of [820, 390, 1440]) {
    await page.setViewportSize({ width, height: 720 });
    assert.ok(await page.locator('.wf-pane').evaluateAll(items => items.every(el => el.scrollWidth <= el.clientWidth + 1)));
  }
  assert.deepEqual(errors, []);
});

test('successful batch task starts its local service and opens the verified Chromium page', options, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'cmux-batch-'));
  t.after(() => rm(folder, { force: true, recursive: true }));
  const agent = join(folder, 'local-agent.cjs');
  const server = [
    'const http = require("node:http");',
    'if (process.env.PORT !== process.argv[2]) process.exit(1);',
    'http.createServer((req, res) => res.writeHead(req.url === "/health" ? 200 : 404,',
    '  {"Content-Type":"text/html"}).end("<title>Task fixture</title>OK"))',
    '  .listen(Number(process.env.PORT), "127.0.0.1");',
  ].join('\n');
  await writeFile(agent, [
    'if (process.argv[2] !== "exec" || !process.argv[3].endsWith("Local batch")) process.exit(1);',
    'require("node:fs").writeFileSync("serve.cjs", ' + JSON.stringify(server) + ');',
  ].join('\n'));
  const { page, data, api, errors } = await desktop(t, agent);
  const repo = await repository(data);
  await page.evaluate('workspaceTasks.open({create:true})');
  await page.fill('#task-repo', repo);
  await page.fill('#task-prompt', 'Local batch');
  await page.selectOption('.task-job select', 'codex');
  await page.selectOption('#task-mode', 'batch');
  await page.click('#task-create summary');
  await page.fill('#task-service', JSON.stringify(process.execPath) + ' serve.cjs {port}');
  await page.fill('#task-route', '/health');
  await page.check('#task-auto');
  await page.click('#task-create button[type=submit]');
  await page.click('#dialog-confirm');
  await page.waitForSelector('#task-main .task-success, #task-main .task-warning', { timeout: 25000 });
  assert.match(await page.innerText('#task-main'), /HTTP 200 · complete · Task fixture/);
  const [task] = (await api('tasks')).tasks;
  assert.equal(task.alive, false);
  assert.equal(task.serving, true);
  assert.equal(task.verification.url, task.url);
  await page.click('[data-do=browser]');
  await page.waitForSelector('#wb-screen:visible');
  assert.equal(await page.inputValue('#wb-surfaces'), task.verification.surface);
  await page.click('#wb-hide');
  await page.click('[data-tool=tasks]');
  await page.click('[data-do=stop]');
  await page.click('#dialog-confirm');
  await page.waitForSelector('#task-main .task-pill[data-status=paused]');
  assert.equal((await api('tasks')).tasks[0].serving, false);
  assert.deepEqual(errors, []);
});

test('closing an earlier tab keeps input on the selected shell and dialogs isolate shortcuts', options, async t => {
  const { page, api, data, errors } = await desktop(t);
  const a = await api('workspaces', { kind: 'shell', title: 'A', local_cwd: data });
  const tab = (title: string) => api('workspaces/' + a.workspace.id + '/terminals', {
    kind: 'shell', title, local_cwd: data, pane_id: a.workspace.layout.id,
  });
  const b = await tab('B');
  const c = await tab('C');
  const output = async (id: string) => (await api('terminals/' + id + '/output?strip=1')).text;
  const selected = () => page.locator('.tab.active').getAttribute('data-tid');
  const shortcutFrames: string[] = [];
  page.on('websocket', socket => {
    if (!socket.url().includes('/ws/terminal/')) return;
    socket.on('framesent', ({ payload }) => {
      const msg = JSON.parse(payload.toString());
      if (msg.type === 'input') shortcutFrames.push(msg.data);
    });
  });
  await page.reload();
  await page.locator('.tab').nth(1).click();
  await waitFor(async () => await selected() === b.terminal.id);
  await page.locator('.tab-close').first().click();
  await page.waitForFunction('document.querySelectorAll(".tab").length === 2');
  await page.waitForSelector('.xterm-helper-textarea:focus');
  assert.equal(await selected(), b.terminal.id);
  await page.keyboard.type('TAB_TARGET');
  await waitFor(async () => (await output(b.terminal.id)).includes('TAB_TARGET'));
  assert.ok(!(await output(c.terminal.id)).includes('TAB_TARGET'));

  await page.keyboard.press('Control+k');
  await page.waitForSelector('#palette-input:focus');
  await page.keyboard.press('Escape');
  await page.waitForSelector('.xterm-helper-textarea:focus');
  assert.ok(!shortcutFrames.join('').includes('\x0b'));
  const deletes: string[] = [];
  page.on('request', r => { if (r.method() === 'DELETE') deletes.push(r.url()); });
  await page.click('#btn-config');
  await page.click('#update-entry button');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#update-entry button:focus');
  await page.keyboard.press('Control+Shift+w');
  await page.keyboard.press('Control+Shift+d');
  await page.keyboard.press('Control+k');
  await page.waitForSelector('#update-entry button:focus');
  assert.equal(await page.locator('#modal-palette').isVisible(), false);
  assert.deepEqual(deletes, []);
  const layout = (await api('state')).workspaces[0].layout;
  assert.deepEqual(layout.tabs, [b.terminal.id, c.terminal.id]);
  assert.deepEqual(errors, []);
});

test('split creation, workspace focus, terminal zoom and preview width stay scoped', options, async t => {
  const { page, api, data, errors } = await desktop(t);
  const left = join(data, 'left'), right = join(data, 'right');
  await Promise.all([mkdir(left), mkdir(right)]);
  const a = await api('workspaces', { kind: 'shell', title: 'left', local_cwd: left });
  const split = await api('workspaces/' + a.workspace.id + '/split', {
    kind: 'shell', title: 'right', local_cwd: right, dir: 'row', pane_id: a.workspace.layout.id,
  });
  const b = await api('workspaces', { kind: 'shell', title: 'other', local_cwd: data });
  await page.reload();
  const activate = async (id: string) => {
    await page.evaluate('activateWorkspace(' + JSON.stringify(id) + ')');
    await page.waitForSelector('.xterm-helper-textarea:focus');
  };
  await activate(a.workspace.id);
  await page.locator('.term-host').nth(1).click();
  await page.keyboard.press('Control+=');
  const optionsOfRight = 'views.get(' + JSON.stringify(split.terminal.id) + ').term.options';
  assert.equal(await page.evaluate(optionsOfRight + '.fontSize'), 15);
  const term = 'views.get(' + JSON.stringify(split.terminal.id) + ').term';
  await api('terminals/' + split.terminal.id + '/input', {
    data: (process.platform === 'win32' ? 'for /L %i in (1,1,100) do @echo %i' : 'seq 1 100') + '\r',
  });
  await page.waitForFunction(term + '.buffer.active.baseY > 30');
  await page.evaluate(term + '.scrollToLine(10)');
  await page.waitForFunction(term + '.buffer.active.viewportY === 10');
  await activate(b.workspace.id);
  await activate(a.workspace.id);
  assert.equal(await page.evaluate('focusedTerminalId'), split.terminal.id);
  await page.waitForFunction(term + '.buffer.active.viewportY === 10');
  assert.equal(await page.evaluate(optionsOfRight + '.fontSize'), 15);
  await page.keyboard.press('Control+0');
  assert.equal(await page.evaluate(optionsOfRight + '.fontSize'), 14);
  await page.locator('.term-host').first().click();
  await page.locator('.tab-add').nth(1).click();
  await page.waitForFunction('document.querySelectorAll(".tab").length === 3');
  const created = await page.locator('.pane').nth(1).locator('.tab.active').getAttribute('data-tid');
  assert.ok(created);
  assert.equal((await api('state')).terminals[created].spec.local_cwd, right);
  await activate(b.workspace.id);
  await page.setViewportSize({width: 1024, height: 700});
  await page.click('#studio-tools [data-tool=browser]');
  await page.waitForSelector('#browser-panel');
  await page.waitForFunction(`document.querySelector('.xterm-screen').getBoundingClientRect().right <=
      document.querySelector('#browser-panel').getBoundingClientRect().left`);
  assert.deepEqual(errors, []);
});

test('renderer preference keeps the shell, handles overlays and falls back on control errors', options, async t => {
  const {page, api, data, errors} = await desktop(t);
  const {terminal} = await api('workspaces', {kind: 'shell', title: 'renderer', local_cwd: data});
  await page.addInitScript(`window.framesSent = [];
    window.cmuxDesktop = {api: {render: async r => {
      window.framesSent.push(r);
      if (window.rejectRender && r.kind === 'layout') throw Error('控件加载失败');
      if (r.kind === 'layout') return {cols: 76, rows: 24};
    }}};`);
  await page.reload();
  await page.waitForSelector('.xterm-helper-textarea', {state: 'attached'});
  const select = page.getByLabel('终端渲染引擎');
  await page.click('#btn-config');
  assert.equal(await select.inputValue(), 'xterm');
  await select.selectOption('windows');
  await page.click('[data-close=modal-config]');
  await page.locator('#modal-config').waitFor({state: 'hidden'});
  await page.click('#btn-config');
  await select.waitFor({state: 'visible'});
  assert.equal(await select.inputValue(), 'xterm');
  await select.selectOption('windows');
  const saved = page.waitForRequest(r => r.url().endsWith('/api/config') && r.method() === 'POST');
  await page.click('#config-save');
  assert.ok(!('terminal_renderer' in (await saved).postDataJSON()));
  await page.waitForSelector('#config-msg.ok');
  await page.keyboard.press('Escape');
  const native = '.term-view[data-renderer=windows]';
  await page.waitForSelector(native);
  const layout = await page.evaluate<{width: number; height: number; palette: number[]}>(
    'framesSent.find(r => r.kind === "layout").layout');
  assert.ok(layout.width > 0 && layout.height > 0);
  assert.equal(layout.palette[0], 0x120c0a);
  assert.equal(layout.palette.length, 19);
  await page.locator('.term-host').click();
  await page.keyboard.type('WT_UNIQUE');
  await waitFor(async () => (await api('terminals/' + terminal.id + '/output?strip=1')).text.includes('WT_UNIQUE'));
  await page.waitForFunction('framesSent.filter(r=>r.kind==="output").map(r=>r.data).join("").includes("WT_UNIQUE")');
  await page.click('#btn-config');
  await page.waitForFunction('framesSent.some(r=>r.kind==="hide")');
  assert.equal(await select.inputValue(), 'windows');
  await page.keyboard.press('Escape');
  await page.waitForSelector(native);
  await page.evaluate('window.rejectRender = true');
  await page.setViewportSize({width: 1100, height: 750});
  await page.waitForSelector('.term-view[data-renderer=fallback]');
  await page.waitForFunction('framesSent.some(r=>r.kind==="close")');
  assert.ok((await api('state')).terminals[terminal.id].alive);
  await page.locator('.term-host').click();
  await page.keyboard.type('STILL_HERE');
  await waitFor(async () => (await api('terminals/' + terminal.id + '/output?strip=1')).text.includes('STILL_HERE'));
  assert.deepEqual(errors, []);
});
