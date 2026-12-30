import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { chromium, type Page } from 'playwright-core';
import { start, waitFor } from './harness.ts';
import { stampIndex } from '../windows/build.ts';

const options = {
  skip: process.env.CMUX_WIN_BROWSER_TEST !== '1' && process.env.CMUX_BROWSER_TEST !== '1',
  timeout: 60000,
};

async function desktop(t: TestContext, agent?: string, bin?: string) {
  // Spawn only the local fixture when the task panel requests a Codex process.
  const original = { ...process.env };
  if (bin) process.env.PATH = bin + delimiter + process.env.PATH;
  if (agent) {
    process.env.CMUX_WIN_CODEX_JS = agent;
    process.env.CMUX_WIN_NODE = process.execPath;
  }
  const app = await start(t).finally(() => {
    for (const key of ['CMUX_WIN_CODEX_JS', 'CMUX_WIN_NODE', 'PATH']) {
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

test('language changes are local, reversible and keep live terminal content intact', options, async t => {
  const {page, api, errors} = await desktop(t);
  const posts: string[] = [];
  page.on('request', req => {
    if (req.method() === 'POST' && /\/api\/(config|restart)$/.test(req.url())) posts.push(req.url());
  });
  // Reopening settings fetches a fresh form while the previous one is still hidden.
  const locale = page.locator('#setting-language:visible');
  const save = page.locator('#config-save');
  await page.click('#btn-config');
  assert.equal(await locale.inputValue(), 'zh-CN');
  await locale.selectOption('en');
  await page.keyboard.press('Escape');
  await page.click('#btn-config');
  assert.equal(await locale.inputValue(), 'zh-CN');
  await locale.selectOption('en');
  await save.click();
  await page.waitForSelector('html[lang=en] #config-msg.ok');
  assert.equal(await save.innerText(), 'Save settings');
  assert.equal(await page.innerText('#btn-config'), 'Settings');
  assert.equal(await page.getAttribute('#sidebar-divider', 'aria-label'), 'Sidebar width');
  assert.ok(await page.getByRole('button', {name:/^Workspace templates /}).isVisible());
  assert.ok(await page.getByRole('button', {name:/^Workspaces /}).isVisible());
  assert.equal(await page.innerText('#btn-custom'), 'Run command');
  assert.equal(await page.innerText('#config-form label[for=setting-language]'), 'Language');
  assert.match(await page.innerText('#config-advanced summary'), /Advanced settings/);
  assert.match(await page.innerText('#update-entry'), /Version and updates/);
  await page.keyboard.press('Escape');
  await page.waitForSelector('#first-run:not([hidden])');
  assert.match(await page.innerText('#first-run'), /Open a local project/);
  await page.reload();
  await page.waitForSelector('html[lang=en] #profile-select:enabled');
  assert.equal(await page.textContent('#btn-profiles'), 'Manage servers');
  await page.click('#sidebar [data-tool=doctor]');
  await page.waitForSelector('#studio-doctor[open]');
  assert.equal(await page.innerText('#diagnostics-title'), 'Environment and recovery');
  await page.keyboard.press('Escape');
  const {terminal} = await api('workspaces', {kind:'shell', title:'管理服务器'});
  await page.waitForSelector('.term-view');
  const view = 'views.get(' + JSON.stringify(terminal.id) + ')';
  await page.evaluate('window.beforeSwitch = ' + view);
  await api('terminals/' + terminal.id + '/input', {data:'echo KEEP_ME\r'});
  await page.waitForFunction('document.querySelector(".xterm-rows").textContent.includes("KEEP_ME")');
  await page.click('#btn-config');
  assert.equal(await locale.inputValue(), 'en');
  await locale.selectOption('zh-CN');
  await save.click();
  await page.waitForSelector('html[lang=zh-CN] #config-msg.ok');
  assert.equal(await save.innerText(), '保存配置');
  assert.equal(await page.innerText('#btn-config'), '配置');
  assert.equal(await page.innerText('#active-title'), '管理服务器');
  assert.equal(await page.evaluate('window.beforeSwitch === ' + view), true);
  assert.match(await page.textContent('.xterm-rows') ?? '', /KEEP_ME/);
  assert.deepEqual(posts, []);
  assert.deepEqual(errors, []);
});

test('a language change follows the result of a combined settings save', options, async t => {
  const {page, errors} = await desktop(t);
  const writes: Record<string, unknown>[] = [];
  await page.route('**/api/config', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    writes.push(route.request().postDataJSON());
    if (writes.length === 1) return route.fulfill({status:400, json:{error:'fixture'}});
    return route.continue();
  });
  await page.click('#btn-config');
  await page.selectOption('#setting-language', 'en');
  await page.fill('#setting-default_remote_cwd', '/workspace/项目');
  await page.click('#config-save');
  await page.waitForSelector('#config-msg.error');
  assert.equal(await page.getAttribute('html', 'lang'), 'zh-CN');
  assert.equal(await page.inputValue('#setting-language'), 'en');
  await page.click('#config-save');
  await page.waitForSelector('html[lang=en] #config-msg.ok');
  assert.equal(await page.inputValue('#setting-default_remote_cwd'), '/workspace/项目');
  assert.equal(writes.length, 2);
  assert.ok(writes.every(body => !('language' in body)));
  assert.deepEqual(errors, []);
});

test('a stale window distinguishes its UI from the running service and refreshes without stopping it', options, async t => {
  const { page, api, errors } = await desktop(t);
  const original = await readFile('static/index.html', 'utf8');
  let ui = '0.0.4';
  const pid = (await api('resources')).process_id;
  await page.route('**/?v=1.0.0', route => route.fulfill({ contentType: 'text/html', body: stampIndex(original, ui) }));
  await page.route('**/api/update', route => route.fulfill({ json: updateStatus }));
  await page.goto(new URL('/?v=1.0.0', page.url()).href);
  async function versions() {
    await page.click('#btn-config');
    await page.getByRole('button', { name: '版本与更新' }).click();
    await page.locator('.update-versions').waitFor();
    return page.locator('.update-versions strong').allTextContents();
  }
  assert.deepEqual(await versions(), ['1.0.0', '1.0.0', '0.0.4']);
  ui = '1.0.0';
  const refresh = page.getByRole('button', { name: '刷新界面' });
  await Promise.all([page.waitForEvent('load'), refresh.click()]);
  assert.deepEqual(await versions(), ['1.0.0', '1.0.0', '1.0.0']);
  assert.equal(await refresh.count(), 0);
  assert.equal((await api('resources')).process_id, pid);
  assert.deepEqual(errors, []);
});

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
  await page.click('[data-do="team"]');
  await page.click('[data-do="tasks"]');
  assert.equal(await page.inputValue('#task-prompt'),'Edit <b>x</b>');
  if (await page.evaluate('CSS.supports("appearance","base-select")')) {
    await page.evaluate('CmuxRuntime.saveLanguage("en")');
    await page.locator('#task-mode selectedcontent').filter({hasText:'Interactive'}).waitFor({state:'attached'});
    await page.evaluate('CmuxRuntime.saveLanguage("zh-CN")');
    await page.locator('#task-mode selectedcontent').filter({hasText:'交互式'}).waitFor({state:'attached'});
    await page.click('.task-job select');
    await page.keyboard.press('Escape');
    assert.ok(await page.isVisible('#task-create'));
  }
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
  const entry = page.locator('#task-sessions [data-kind=development]');
  await entry.locator('.task-link').waitFor();
  assert.equal(await entry.locator('strong').innerText(),task.title);
  await page.click('#btn-shell');
  await page.waitForFunction('!activeWorkspace()?.task_id');
  await entry.locator('.task-link').click();
  await page.waitForFunction('focusedTerminalId==='+JSON.stringify(task.terminal_id));
  assert.equal(await page.evaluate('activeWorkspace().task_id'),task.id);
  await page.click('[data-tool=tasks]');
  assert.equal(await page.textContent('.task-prompt'), task.prompt);
  await page.click('[data-do=stop]');
  await page.click('#dialog-confirm');
  await page.waitForSelector('#task-main .task-pill[data-status=paused]');
  await page.keyboard.press('Escape');
  await page.waitForSelector('[data-tool=tasks]:focus');
  assert.equal((await api('tasks')).tasks[0].alive, false);
  await entry.locator('.task-link').click();
  await page.locator('#task-main .task-pill[data-status=paused]').waitFor();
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

test('automation opens a typed port or the current redirected page on this computer', options, async t => {
  const {page, api, errors} = await desktop(t);
  const server = createServer((req, res) => {
    if (req.url === '/from?test=1') res.writeHead(302, {location:'/result?view=full#now'}).end();
    else res.writeHead(200, {'Content-Type':'text/html'}).end('<title>Browser fixture</title>ready');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const binding = server.address();
  assert.ok(binding && typeof binding !== 'string');
  const to = 'http://127.0.0.1:' + binding.port + '/result?view=full#now';
  const forwards: unknown[] = [];
  await page.route('**/api/port-forward', route => {
    forwards.push(route.request().postDataJSON());
    return route.fulfill({json:{local_port:binding.port}});
  });
  await api('config', {profiles:[{id:'remote',name:'开发机',ssh_target:'devbox'}]});
  await page.evaluate('refreshStatus()');
  await page.evaluate('window.opened=[];window.cmuxDesktop={api:{open_external:async url=>{opened.push(url);return true}}};workspaceBrowser.open()');
  const button = page.getByRole('button',{name:'在本机浏览器打开'});
  assert.ok(await button.isVisible());
  assert.ok(await button.isDisabled());
  await page.fill('#wb-address', '5173');
  await button.click();
  assert.deepEqual(await page.evaluate('opened'), ['http://localhost:5173/']);
  assert.equal(await page.locator('#wb-surfaces option').count(), 0);
  await page.focus('#wb-host');
  await page.selectOption('#wb-host','remote');
  await page.fill('#wb-address','localhost:5173/from?test=1');
  await page.click('#wb-open');
  await page.waitForSelector('#wb-screen:visible');
  await page.waitForFunction('document.querySelector("#wb-address").value==="" && document.querySelector("#wb-url").textContent===' + JSON.stringify(to));
  await button.click();
  assert.equal(await page.evaluate('opened.at(-1)'), to);
  assert.deepEqual(forwards, [{profile_id:'remote',port:5173}]);
  await page.click('#wb-take');
  await page.waitForSelector('#wb-inputs:not(.hidden)');
  await button.click();
  assert.equal(await page.evaluate('opened.at(-1)'), to);
  assert.ok(await page.locator('#wb-inputs').isVisible());
  await page.fill('#wb-address','localhost:4173/other?q=1#heading');
  await button.click();
  await page.waitForFunction('opened.length === 4');
  assert.equal(await page.evaluate('opened.at(-1)'), 'http://127.0.0.1:' + binding.port + '/other?q=1#heading');
  assert.deepEqual(forwards[1], {profile_id:'remote',port:4173});
  assert.equal(await page.locator('#wb-surfaces option').count(), 1);
  await page.selectOption('#wb-host','');
  await page.fill('#wb-address','file:///C:/tmp/example.html');
  await button.click();
  await page.getByText(/本机打开失败/).waitFor();
  assert.equal(await page.evaluate('opened.length'), 4);
  await page.fill('#wb-address','');
  await page.evaluate('cmuxDesktop.api.open_external=async()=>false');
  await button.click();
  await page.getByText(/未能打开本机默认浏览器/).waitFor();
  await page.evaluate('delete window.cmuxDesktop');
  const [tab] = await Promise.all([page.waitForEvent('popup'), button.click()]);
  await tab.waitForURL(to);
  assert.equal(await tab.title(), 'Browser fixture');
  await tab.close();
  await page.click('#wb-stop');
  await page.waitForSelector('#wb-empty:visible');
  assert.ok(await button.isDisabled());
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

test('new tabs and splits start with the visible grid and refit after a background resize', options, async t => {
  const {page, errors} = await desktop(t);
  await page.setViewportSize({width:1740,height:960});
  const launch = async (button: string, route: string) => {
    const [result] = await Promise.all([page.waitForResponse('**/api/'+route), page.click(button)]);
    const {grid} = result.request().postDataJSON();
    const {terminal} = await result.json();
    const term = 'views.get('+JSON.stringify(terminal.id)+')?.term';
    await page.waitForFunction(term+'?.options.disableStdin === false && '+term+'.cols > 2');
    const proposed = await page.evaluate<{cols:number;rows:number}>('views.get('+JSON.stringify(terminal.id)+').fitAddon.proposeDimensions()');
    assert.deepEqual(grid, proposed);
    await page.waitForFunction(term+'.cols === '+grid.cols+' && '+term+'.rows === '+grid.rows);
    return {id:terminal.id as string, cols:grid.cols as number, rows:grid.rows as number};
  };
  const a = await launch('#btn-shell','workspaces');
  assert.ok(a.cols > 130);
  const b = await launch('.tab-add','workspaces/*/terminals');
  assert.equal(b.cols, a.cols);
  await page.setViewportSize({width:1160,height:840});
  await page.waitForFunction('views.get('+JSON.stringify(b.id)+').term.cols < '+b.cols);
  const c = await launch('#btn-add-shell','workspaces/*/terminals');
  assert.ok(c.cols < b.cols);
  for (const tab of [a, b, c, a]) {
    await page.locator('.tab[data-tid="'+tab.id+'"]').click();
    await page.waitForFunction('document.querySelector(".tab.active").dataset.tid === '+JSON.stringify(tab.id)+
      ' && views.get('+JSON.stringify(tab.id)+')?.term.cols === '+c.cols);
  }
  const d = await launch('#btn-split-row','workspaces/*/split');
  assert.ok(d.cols < c.cols);
  const e = await launch('#btn-split-col','workspaces/*/split');
  assert.ok(e.rows < d.rows);
  assert.equal(e.cols, d.cols);
  assert.deepEqual(errors, []);
});

test('CLI titles and manual names stay with their own tab even when the view is evicted', options, async t => {
  const {page, api, data, errors} = await desktop(t);
  await page.evaluate(() => localStorage.setItem('cmux-win:background-views', '0'));
  await writeFile(join(data, 'cli.cjs'), [
    "process.stdout.write('\\x1b]0;Kimi · 退货单 <b>\\x07');",
    "require('node:readline').createInterface({input:process.stdin}).on('line',()=>process.stdout.write('\\x1b]2;审核单\\x1b\\\\'));",
  ].join('\n'));
  const shell = {kind:'shell', local_cwd:data, title:'Shell'};
  const {workspace, terminal:a} = await api('workspaces', shell);
  const {terminal:b} = await api('workspaces/'+workspace.id+'/terminals', shell);
  await page.reload();
  const first = page.locator('.tab[data-tid="'+a.id+'"]');
  const title = first.locator('.tab-title');
  const current = page.locator('.tab.active[data-tid="'+b.id+'"]');
  await current.waitFor();
  assert.equal(await page.evaluate('views.has('+JSON.stringify(a.id)+')'), false);
  const send = (data:string) => api('terminals/'+a.id+'/input', {data});
  await send('node cli.cjs\r');
  await title.filter({hasText:'Kimi · 退货单 <b>'}).waitFor();
  assert.equal(await title.locator('b').count(), 0);
  await first.locator('.tab-rename').click();
  const input = page.locator('#dialog-fields input');
  await input.fill('采购');
  await input.press('Enter');
  await title.filter({hasText:'采购'}).waitFor();
  await send('next\r');
  await waitFor(async () => (await api('state')).terminals[a.id].cli_title === '审核单');
  assert.equal(await title.innerText(), '采购');
  assert.equal(await current.locator('.tab-title').innerText(), 'Shell');
  assert.equal(await page.innerText('#active-title'), workspace.name);
  await page.reload();
  await title.filter({hasText:'采购'}).waitFor();
  await first.click();
  await page.waitForSelector('.tab.active[data-tid="'+a.id+'"]');
  await title.dblclick();
  assert.equal(await input.inputValue(), '采购');
  await input.fill('');
  await input.press('Enter');
  await title.filter({hasText:'审核单'}).waitFor();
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

test('Codex wheel reports use the visible cell of the scaled WT grid', options, async t => {
  const {page, errors} = await desktop(t);
  const term = {id:'codex', workspace_id:'w', title:'Codex', kind:'codex', alive:true,
    state:'idle', spec:{thread_id:'019c7714-3b77-74d1-9866-e1f484aae2ab'}};
  await page.route('**/api/terminals/codex/codex-history', route => route.fulfill({json:{
    messages:[{role:'assistant',text:'earlier\n'.repeat(50)+'\n**line0** at boundary\n\n'+'later\n'.repeat(110)}],cursor:null,
  }}));
  const snap = {active_workspace:'w', terminals:{codex:term}, notifications:[], workspaces:[{
    id:'w', name:'Codex', layout:{type:'leaf', id:'leaf', active:0, tabs:['codex']},
  }]};
  const wheels: string[] = [];
  let socket!: import('playwright-core').WebSocketRoute;
  await page.route('**/api/state', route => route.fulfill({json:snap}));
  await page.routeWebSocket('**/ws/state', ws => ws.send(JSON.stringify({type:'state', state:snap})));
  await page.routeWebSocket('**/ws/terminal/codex', ws => {
    socket = ws;
    ws.onMessage(raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === 'input' && /^\x1b\[<6[45];/.test(frame.data)) wheels.push(frame.data);
    });
    ws.send(JSON.stringify({type:'init', terminal:term}));
    ws.send(Buffer.from('\x1b[?1049h\x1b[?1003h\x1b[?1006h'));
  });
  await page.setViewportSize({width:1440, height:900});
  await page.addInitScript(() => {
    if (window !== window.top) return;
    localStorage.setItem('cmux-win:renderer', 'windows');
    Object.assign(window, {cmuxDesktop:{api:{render:async (r:{kind:string; id:number; offset?:number}) => {
      if (r.kind === 'layout') {
        Object.assign(window, {paneId:r.id});
        return {cols:99, rows:28, pixelWidth:1040, pixelHeight:586, nativeViewport:true, historyRows:83};
      }
      if (r.kind === 'viewport') Object.assign(window, {offset:r.offset});
    }}}});
  });
  await page.reload();
  await page.waitForFunction('views.get("codex")?.term.modes.mouseTrackingMode === "any"');
  const rect = (await page.locator('.term-view[data-renderer=windows] .xterm-screen').boundingBox())!;
  // Row 21 is in the transcript. Unscaled coordinates can land in the prompt below it.
  await page.mouse.move(rect.x + 49.5 * rect.width / 99, rect.y + 20.5 * rect.height / 28);
  await page.mouse.wheel(0, -120);
  await waitFor(() => wheels.length > 0);
  await page.mouse.wheel(0, 120);
  await waitFor(() => wheels.length > 1);
  assert.deepEqual(wheels, ['\x1b[<64;50;21M', '\x1b[<65;50;21M']);
  // Windows may route the wheel to the overlay HWND instead of WebView2.
  // Use the same cell and verify one report per event, only for this pane.
  const paneId = await page.evaluate<number>('window.paneId');
  const nativeWheel = (delta:number, other = false) => page.evaluate(([delta, id]) => {
    window.dispatchEvent(new CustomEvent('cmux:wheel', {detail:[id,520,429,delta,0,false]}));
  }, [delta, paneId + Number(other)]);
  await nativeWheel(120, true);
  await nativeWheel(120);
  await nativeWheel(-120);
  await waitFor(() => wheels.length >= 4, 3);
  assert.deepEqual(wheels.slice(2), wheels.slice(0,2));
  // In regular scrollback the wheel should move the viewport, not reach the PTY.
  socket.send(Buffer.from('\x1b[?1003;1006;1049l' + Array.from({length:110}, (_,i) => (i ? 'line'+i : 'line0 at boundary')+'\r\n').join('')));
  await page.waitForFunction('views.get("codex").term.buffer.active.baseY === 83');
  await nativeWheel(120);
  await page.waitForFunction('window.offset > 0');
  await nativeWheel(12000);
  await page.waitForFunction('window.offset === 83');
  assert.match(await page.innerText('.xterm-rows'), /^line0\b/);
  assert.equal(await page.locator('.codex-history').count(),0);
  await nativeWheel(120);
  const history = page.locator('.codex-history-scroll');
  await history.filter({hasText:'at boundary'}).waitFor();
  // This terminal line spans a bold fragment and a plain text node.
  const anchor = await history.locator('p strong').boundingBox();
  const gap = anchor!.y - (await history.boundingBox())!.y;
  assert.ok(gap > 35 && gap < 145, 'history opens just above the matching rendered line');
  await page.locator('.term-view[data-renderer=windows]').waitFor({state:'hidden'});
  await page.keyboard.press('Escape');
  await page.locator('.term-view[data-renderer=windows]').waitFor();
  await nativeWheel(-12000);
  await page.waitForFunction('window.offset === 0');
  assert.match(await page.innerText('.xterm-rows'), /line109\b/);
  assert.equal(wheels.length, 4);
  assert.deepEqual(errors, []);
});

test('reading Codex history keeps the same rows during mouse tracking, output and resize', options, async t => {
  const {page, errors} = await desktop(t);
  const term = {id:'read', workspace_id:'w', title:'Codex', kind:'codex', alive:true, state:'idle', spec:{}};
  const snap = {active_workspace:'w', terminals:{read:term}, notifications:[], workspaces:[{
    id:'w', name:'Codex', layout:{type:'leaf', id:'leaf', active:0, tabs:['read']},
  }]};
  const row = 'P0    长时间运行稳定性    待验证';
  const transcript = Array.from({length:110}, (_, i) =>
    i === 12 ? row : i === 100 ? '› 现在的能力如何？' : 'line'+i).join('\r\n')+'\r\n';
  const mouse: string[] = [];
  let socket!: import('playwright-core').WebSocketRoute;
  await page.route('**/api/state', route => route.fulfill({json:snap}));
  await page.routeWebSocket('**/ws/state', ws => ws.send(JSON.stringify({type:'state', state:snap})));
  await page.routeWebSocket('**/ws/terminal/read', ws => {
    socket = ws;
    ws.onMessage(raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === 'input' && frame.data.startsWith('\x1b[<')) mouse.push(frame.data);
    });
    ws.send(JSON.stringify({type:'init', terminal:term}));
    ws.send(Buffer.from(transcript+'\x1b[?1003h\x1b[?1006h'));
  });
  await page.addInitScript(`
    if (window === window.top) localStorage.setItem('cmux-win:renderer', 'windows');
    window.paint = {rows:82, hides:0, closed:0};
    window.cmuxDesktop = {api:{render:async r => {
      if (r.kind==='layout') return {cols:99,rows:28,nativeViewport:true,historyRows:paint.rows};
      if (r.kind==='output' && r.data.includes('tail')) return {historyRows:paint.rows=84};
      if (r.kind==='hide') paint.hides++;
      if (r.kind==='close') paint.closed++;
    }}};
  `);
  await page.reload();
  const path = 'views.get("read").term';
  const native = page.locator('.term-view[data-renderer=windows]');
  await native.waitFor();
  await page.waitForFunction(path + '.modes.mouseTrackingMode === "any"');
  assert.equal(await page.evaluate(path+'.buffer.active.baseY'), 83);
  const screen = (await page.locator('.xterm-screen').boundingBox())!;
  await page.evaluate(path+'.scrollToLine(10)');
  await page.mouse.move(screen.x+55, screen.y+66);
  assert.equal(await page.evaluate(path+'.buffer.active.viewportY'), 10);
  await native.waitFor({state:'hidden'});
  // The native history catches up. Don't swap renderers mid-read.
  socket.send(Buffer.from('tail\r\n'));
  await page.waitForFunction('paint.rows === 84 && '+path+'.buffer.active.baseY === 84');
  await page.setViewportSize({width:1150, height:800});
  await page.waitForFunction('document.querySelector(".xterm-rows").innerText.startsWith("line10")');
  const visible = await page.innerText('.xterm-rows');
  assert.equal(visible.split(row).length, 2);
  assert.doesNotMatch(visible, /现在的能力如何/);
  assert.equal(await native.count(), 0);
  await page.mouse.wheel(0, -120);
  await page.waitForFunction(path+'.buffer.active.viewportY < 10');
  await page.mouse.wheel(0, 12000);
  await native.waitFor();
  assert.equal(await page.evaluate(path+'.buffer.active.viewportY'), 84);
  // A client requesting mouse reports still allows explicit local history.
  await page.keyboard.down('Shift');
  await page.mouse.wheel(0, -120);
  await page.keyboard.up('Shift');
  await page.waitForFunction(path+'.buffer.active.viewportY < 84');
  assert.deepEqual(await page.evaluate('paint'), {rows:84, hides:1, closed:0});
  assert.deepEqual(mouse, []);
  assert.deepEqual(errors, []);
});

test('remote selection follows the last visible row and Ctrl+C only interrupts without a selection', options, async t => {
  const { page, errors } = await desktop(t);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const term = {id:'copy', workspace_id:'w', title:'Remote', kind:'ssh', alive:true, state:'idle', spec:{}};
  const snap = {active_workspace:'w', terminals:{copy:term}, notifications:[], workspaces:[{
    id:'w', name:'Remote', layout:{type:'leaf', id:'leaf', active:0, tabs:['copy']},
  }]};
  const inputs: string[] = [];
  const sizes: string[] = [];
  let socket!: import('playwright-core').WebSocketRoute;
  await page.route('**/api/state', route => route.fulfill({json:snap}));
  await page.routeWebSocket('**/ws/state', ws => ws.send(JSON.stringify({type:'state', state:snap})));
  await page.routeWebSocket('**/ws/terminal/copy', ws => {
    socket = ws;
    ws.onMessage(raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === 'input') inputs.push(frame.data);
      if (frame.type === 'resize') sizes.push(frame.cols + 'x' + frame.rows);
    });
    ws.send(JSON.stringify({type:'init', terminal:term}));
    ws.send(Buffer.from('\x1b[36;1Hbottom'));
  });
  await page.addInitScript(() => {
    const renders: {kind:string; rects?:number[][]}[] = [];
    Object.assign(window, {renders, cmuxDesktop: {api: {render: async (r: {kind:string; rects?:number[][]}) => {
      renders.push(r);
      if (r.kind === 'selection') return !sessionStorage.getItem('rejectOverlay');
      if (r.kind === 'layout') {
        await new Promise(resolve => setTimeout(resolve, 50));
        return {cols:72, rows:36, pixelWidth:576, pixelHeight:612, selectionOverlay:true};
      }
    }}}});
  });
  for (const native of [false, true]) {
    sizes.length = 0;
    await page.evaluate(value => localStorage.setItem('cmux-win:renderer', value), native ? 'windows' : 'xterm');
    await page.reload();
    const screen = page.locator('.xterm-screen');
    await screen.waitFor();
    if (native) await page.waitForSelector('.term-view[data-renderer=windows]');
    await page.waitForFunction('views.get("copy").term.rows > 25');
    const [cols, rows] = await page.evaluate<number[]>('[views.get("copy").term.cols, views.get("copy").term.rows]');
    await waitFor(() => sizes.at(-1) === cols + 'x' + rows);
    if (native) {
      await page.waitForFunction('views.get("copy").term.buffer.active.getLine(35)?.translateToString(true) === "bottom"');
      assert.deepEqual(sizes, ['72x36']);
    }
    const rect = (await screen.boundingBox())!;
    const w = native ? 8 : rect.width / cols, h = native ? 17 : rect.height / rows;
    const initial = sizes.length;
    const expectHighlight = async (rects:number[][]) => {
      await page.waitForFunction(expected =>
        JSON.stringify((window as any).renders.findLast((r:{kind:string}) => r.kind === 'selection')?.rects)
          === JSON.stringify(expected), rects);
      assert.equal(await page.locator('.term-view').getAttribute('data-renderer'), 'windows');
      assert.deepEqual(await screen.boundingBox(), rect);
    };
    socket.send(Buffer.from('\x1b[2;1H🔵运行中\r\n🟡等待你'));
    await page.waitForFunction('views.get("copy").term.buffer.active.getLine(2)?.translateToString(true) === "🟡等待你"');
    assert.deepEqual(await page.evaluate('[1,2].map(y => views.get("copy").term.buffer.active.getLine(y).getCell(0).getWidth())'), [2,2]);
    if (native) {
      await page.mouse.move(rect.x + 8 * w, rect.y + 2.5 * h);
      await page.mouse.down();
      await page.mouse.move(rect.x + 2 * w, rect.y + .5 * h, {steps:3});
      await expectHighlight([[2,0,70,1],[0,1,72,1],[0,2,8,1]]);
      await page.mouse.up();
      assert.match(await page.evaluate<string>('views.get("copy").term.getSelection()'), /🔵运行中\r?\n🟡等待你$/);
      await page.evaluate('views.get("copy").term.clearSelection()');
      await expectHighlight([]);
    }
    for (const [text, shift, tracking] of [['首次', true, false], ['中文', false, false], ['终端', true, true]] as const) {
      socket.send(Buffer.from((tracking ? '\x1b[?1000h\x1b[?1006h' : '') +
        '\x1b[' + rows + ';63H' + text));
      await page.waitForFunction('views.get("copy").term.buffer.active.getLine(' + (rows - 1) +
        ')?.translateToString(true).includes("' + text + '")');
      const y = rect.y + (rows - .5) * h;
      if (shift) await page.keyboard.down('Shift');
      await page.mouse.move(rect.x + 62 * w, y);
      await page.mouse.down();
      await page.mouse.move(rect.x + 66 * w, y, {steps:4});
      if (native) await expectHighlight([[62,35,4,1]]);
      assert.equal(await page.evaluate('views.get("copy").term.getSelection()'), text);
      await page.mouse.up();
      if (shift) await page.keyboard.up('Shift');
      assert.ok((await screen.boundingBox())!.height <= (await page.locator('.term-view').boundingBox())!.height);
      await page.evaluate(() => navigator.clipboard.writeText('clipboard-before-copy'));
      await page.keyboard.press('Control+c');
      await page.waitForFunction(async value => (await navigator.clipboard.readText()) === value, text);
      assert.deepEqual(inputs, []);
      await page.evaluate('views.get("copy").term.clearSelection()');
      if (native) await expectHighlight([]);
    }
    if (native) assert.deepEqual(await page.evaluate('renders.filter(r => ["layout", "hide"].includes(r.kind)).map(r => r.kind)'), ['layout']);
    assert.equal(sizes.length, initial);
    await page.keyboard.press('Control+c');
    await waitFor(() => inputs.length > 0);
    assert.deepEqual(inputs.splice(0), ['\x03']);
    if (native) {
      // A failed overlay should still leave a usable xterm selection. Clearing
      // it must return to the existing WT pane without reconnecting the PTY.
      await page.evaluate('sessionStorage.setItem("rejectOverlay","1"); views.get("copy").term.select(0,1,8)');
      await page.waitForSelector('.term-view[data-renderer=windows]', {state:'hidden'});
      assert.equal(await page.evaluate('views.get("copy").term.getSelection()'), '🔵运行中');
      await page.evaluate('views.get("copy").term.clearSelection()');
      await page.waitForSelector('.term-view[data-renderer=windows]');
      assert.equal(sizes.length, initial);
    }
  }
  assert.deepEqual(errors, []);
});

test('sidebar status describes the connection without exposing the address in its label or tooltip', options, async t => {
  const {page, errors} = await desktop(t);
  const profiles = [
    {id:'default', name:'本机'},
    {id:'codex', name:'开发机', remote_host:'192.0.2.10'},
    {id:'ssh', name:'备用', ssh_target:'user@192.0.2.11'},
    {id:'both', name:'混合', remote_host:'codex.example.test', ssh_target:'user@devbox'},
  ];
  let status: object = {};
  await page.route('**/api/status', route => route.fulfill({json:status}));
  const badge = page.locator('#remote-status');
  for (const [active_profile, remote_ok, label, dot] of [
    ['codex', true, '远程 Codex 在线', 'ok'],
    ['codex', false, '远程 Codex 不可达', 'bad'],
    ['codex', null, '远程 Codex 检测中…', ''],
    ['both', true, '远程 Codex 在线', 'ok'],
    ['ssh', null, '远程 SSH', ''],
    ['default', null, '本机已就绪', ''],
  ] as const) {
    status = {profiles, active_profile, remote_ok};
    await page.evaluate('refreshStatus()');
    assert.equal(await badge.textContent(), label);
    assert.equal(await badge.getAttribute('title'), label);
    assert.equal(await badge.locator('.dot').evaluate(el => el.className.trim()), ('dot ' + dot).trim());
  }
  await page.route('**/api/status', route => route.fulfill({status:503}));
  await page.evaluate('refreshStatus()');
  assert.equal(await badge.textContent(), '服务未连接');
  assert.equal(await badge.getAttribute('title'), '服务未连接');
  assert.equal(await badge.locator('.dot.warn').count(), 1);
  assert.deepEqual(errors, []);
});

test('sidebar lists collapse independently and keep counts and actions available across reloads', options, async t => {
  const {page, api, data, errors} = await desktop(t);
  const templates = page.locator('button[aria-controls="template-list"]');
  const workspaces = page.locator('button[aria-controls="workspace-list"]');
  const footerY = () => page.locator('.sidebar-foot').evaluate(el => el.getBoundingClientRect().top);
  await page.click('#btn-shell');
  await page.waitForSelector('.ws-item.active');
  const bottom = await footerY();
  assert.equal(await templates.getAttribute('aria-expanded'), 'true');
  assert.equal(await workspaces.getAttribute('aria-expanded'), 'true');
  await templates.click();
  await page.click('#template-capture');
  await page.fill('#dialog-fields [data-field=name]', '开发环境');
  await page.click('#dialog-confirm');
  await page.locator('#template-count', {hasText:'1'}).waitFor();
  assert.ok(await page.locator('#template-list').isHidden());
  assert.ok(await page.locator('.ws-item.active').isVisible());
  // Saving a template triggers a snapshot refresh. Keep the key target through
  // the next layout frame so Space still activates the button on keyup.
  await workspaces.focus();
  await page.keyboard.down('Space');
  await page.evaluate('refreshState().then(() => new Promise(resolve => requestAnimationFrame(() => resolve())))');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-controls')), 'workspace-list');
  await page.keyboard.up('Space');
  assert.equal(await workspaces.getAttribute('aria-expanded'), 'false');
  await page.click('#btn-shell');
  await page.locator('#workspace-count', {hasText:'2'}).waitFor();
  assert.ok(await page.locator('#workspace-list').isHidden());
  assert.equal(await footerY(), bottom);
  for (let i = 0; i < 10; i++) {
    await api('templates/custom', {name:'Template ' + i, shell_profile:'powershell', local_cwd:data, command:'echo test'});
  }
  await page.reload();
  await page.waitForSelector('.tab.active');
  assert.equal(await templates.getAttribute('aria-expanded'), 'false');
  assert.equal(await workspaces.getAttribute('aria-expanded'), 'false');
  await templates.press('Enter');
  await page.locator('.tpl-name', {hasText:'开发环境'}).waitFor();
  assert.ok(await page.locator('#workspace-list').isHidden());
  await page.setViewportSize({width:1050, height:810});
  assert.ok(await page.locator('#template-list').evaluate(el => el.scrollHeight > el.clientHeight && el.clientHeight > 150));
  assert.ok(await page.locator('#sidebar').evaluate(el => el.scrollHeight === el.clientHeight));
  await page.reload();
  await page.waitForSelector('#template-list .tpl-item');
  assert.ok(await page.locator('#workspace-list').isHidden());
  await workspaces.click();
  await page.waitForSelector('.ws-item.active');
  assert.equal(await page.locator('.ws-item').count(), 2);
  assert.deepEqual(errors, []);
});

test('sidebar divider resizes the terminal, remembers the preferred width and resets on double click', options, async t => {
  const {page, errors, resizes, inputs} = await xtermOnly(t, Buffer.from('ready\r\n'));
  const divider = page.getByRole('separator', {name:'侧栏宽度'});
  const width = () => page.locator('#sidebar').evaluate(el => el.getBoundingClientRect().width);
  const initial = await width();
  await waitFor(() => resizes.length > 0);
  const cols = resizes.at(-1)![0];
  const box = (await divider.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  assert.equal(x, initial);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 100, y, {steps:5});
  await page.mouse.up();
  assert.equal(await width(), initial + 100);
  await waitFor(() => resizes.at(-1)![0] < cols);
  assert.deepEqual(inputs, []);

  await page.click('#btn-collapse');
  assert.ok(await divider.isHidden());
  await page.click('#btn-collapse');
  assert.equal(await width(), initial + 100);
  await page.reload();
  await divider.waitFor();
  assert.equal(await width(), initial + 100);
  await page.setViewportSize({width:720, height:620});
  assert.ok(await width() <= 360);
  await page.setViewportSize({width:500, height:620});
  assert.ok(await divider.isHidden());
  assert.equal(await width(), 245);
  await page.setViewportSize({width:1050, height:730});
  assert.equal(await width(), initial + 100);
  await divider.press('ArrowRight');
  assert.equal(await width(), initial + 116);
  // Set up the stale bounds and dispatch the key in one browser task so a
  // pending native resize notification cannot run between those two actions.
  const resize = await divider.evaluate(handle => {
    const sidebar = document.getElementById('sidebar')!;
    sidebar.style.maxWidth = '245px';
    window.dispatchEvent(new Event('resize'));
    const cachedMax = handle.getAttribute('aria-valuemax');
    sidebar.style.removeProperty('max-width');
    handle.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowRight', bubbles:true, cancelable:true}));
    return {cachedMax, width:sidebar.getBoundingClientRect().width};
  });
  assert.deepEqual(resize, {cachedMax:'245', width:initial + 132});
  await divider.press('End');
  assert.equal(await width(), Number(await divider.getAttribute('aria-valuemax')));
  assert.ok(await page.locator('#main').evaluate(el => el.clientWidth >= 550));
  await divider.press('Home');
  assert.equal(await width(), Number(await divider.getAttribute('aria-valuemin')));
  await divider.dblclick();
  assert.equal(await width(), initial);
  assert.equal(await page.evaluate(() => localStorage.getItem('cmux-win:sidebar-width')), null);
  assert.deepEqual(errors, []);
});

test('sidebar server picker keeps long names compact and switches by keyboard and mouse', options, async t => {
  const {page, api, errors} = await desktop(t);
  const dev = {id:'dev', name:'开发机', ssh_target:'user@devbox', default_remote_cwd:'/work/dev'};
  const lab = {id:'lab', name:'研究 <b>Lab</b> staging.cluster-cn-03.example.test', jupyter_url:'https://lab.example.test/'};
  const both = {id:'both', name:'构建', ssh_target:'build', remote_host:'example.test', token_file:'fixture-path'};
  await api('config', {profiles:[dev, lab, both], active_profile:dev.id});
  await page.setViewportSize({width:720, height:530});
  await page.reload();
  const picker = page.locator('#profile-select');
  await page.waitForSelector('#profile-select:enabled');
  assert.equal(await picker.locator('selectedcontent .server-name').textContent(), dev.name);
  assert.deepEqual(await picker.locator('option[value=both] .server-type').allTextContents(), ['SSH', 'Codex']);
  assert.equal(await picker.locator('b').count(), 0);

  await picker.click();
  const row = picker.locator('option[value=lab]');
  await row.waitFor();
  assert.equal(await row.locator('.server-name').textContent(), lab.name);
  assert.ok(await row.evaluate(el => {
    const rect = el.getBoundingClientRect();
    const trigger = el.closest('select')!.getBoundingClientRect();
    return rect.left >= trigger.left && rect.right <= trigger.right && rect.height === el.previousElementSibling!.clientHeight;
  }));
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  assert.equal(await picker.inputValue(), dev.id);

  await picker.click();
  await page.keyboard.press('ArrowDown');
  await page.evaluate('refreshStatus()');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#btn-jupyter:visible');
  assert.equal(await picker.locator('selectedcontent .server-type').textContent(), 'Jupyter');
  assert.ok((await picker.getAttribute('title'))?.includes(lab.name));
  await picker.click();
  await picker.locator('option[value=dev] .server-name').click();
  await page.waitForSelector('#btn-ssh:visible');
  assert.equal(await picker.inputValue(), dev.id);
  assert.equal(await page.inputValue('#remote-cwd'), dev.default_remote_cwd);
  assert.deepEqual(errors, []);
});

test('server manager lists the default and saved connections before opening any editor', options, async t => {
  const {page, api, errors} = await desktop(t);
  const dev = {id:'dev', name:'开发机', ssh_target:'user@devbox', ssh_port:2202};
  const build = {id:'build', name:'构建 <b>机</b>', ssh_target:'build', remote_host:'example.test', token_file:'fixture-path'};
  await api('config', {remote_host:'127.0.0.1', remote_ingress_host:'codex.test', remote_port:1,
    profiles:[dev, build], active_profile:'default'});
  await page.reload();
  await page.waitForFunction('document.querySelector("#profile-select").options.length === 3');
  await page.click('#btn-profiles');
  const list = page.locator('#profile-list');
  await list.waitFor();
  const current = list.locator('li[aria-current] strong');
  assert.deepEqual(await list.locator('strong').allTextContents(), ['默认服务器', dev.name, build.name]);
  assert.equal(await current.innerText(), '默认服务器');
  assert.equal(await list.locator('b').count(), 0);
  assert.match(await list.innerText(), /SSH user@devbox:2202/);
  assert.match(await list.innerText(), /Codex example.test:443/);
  assert.ok(!(await list.innerText()).includes(build.token_file));
  assert.ok(await page.locator('#profile-form').isHidden());
  await list.getByRole('button', {name:'选用 开发机'}).click();
  await page.waitForSelector('#profile-list li[data-id=dev][aria-current]');
  assert.equal(await page.inputValue('#profile-select'), 'dev');
  assert.deepEqual((await api('config')).config.profiles, [dev, build]);
  await list.getByRole('button', {name:'编辑 构建'}).click();
  const form = page.locator('#profile-form');
  await form.waitFor();
  assert.equal(await form.getByLabel('本机令牌文件路径').inputValue(), build.token_file);
  await page.keyboard.press('Escape');
  await list.waitFor();
  assert.equal(await current.innerText(), dev.name);
  await list.getByRole('button', {name:'编辑 开发机'}).click();
  await form.waitFor();
  assert.equal(await form.getByLabel('SSH 端口').inputValue(), '2202');
  await form.getByLabel('服务器名称').fill('开发机 2');
  await page.click('#profile-save');
  await list.waitFor();
  assert.equal(await current.innerText(), '开发机 2');
  const saved = (await api('config')).config;
  assert.deepEqual(saved.profiles.map((p:{id:string}) => p.id), ['dev', 'build']);
  assert.deepEqual(saved.profiles[1], build);
  await list.getByRole('button', {name:'配置 默认服务器'}).click();
  await page.waitForSelector('#modal-config:not(.hidden)');
  assert.equal(await page.inputValue('#setting-remote_host'), '127.0.0.1');
  assert.ok(await page.locator('#modal-profiles').isHidden());
  assert.deepEqual(errors, []);
});

test('adding and removing a server returns to the updated list and keeps the built-in entry', options, async t => {
  const {page, api, errors} = await desktop(t);
  const list = page.locator('#profile-list');
  const form = page.locator('#profile-form');
  await page.click('#btn-profiles');
  await list.waitFor();
  assert.equal(await list.locator('li').count(), 1);
  assert.equal(await list.locator('li[aria-current]').getAttribute('data-id'), 'default');
  await page.click('#profile-new');
  assert.ok(await page.locator('#profile-delete').isHidden());
  await form.getByLabel('服务器名称').fill('新开发机');
  await form.getByLabel('SSH 目标').fill('devbox');
  await page.click('#profile-save');
  await list.waitFor();
  assert.equal(await list.locator('li[aria-current] strong').innerText(), '新开发机');
  const saved = (await api('config')).config;
  assert.equal(saved.profiles.length, 1);
  assert.equal(saved.active_profile, saved.profiles[0].id);
  await page.reload();
  await page.click('#btn-profiles');
  await list.waitFor();
  assert.equal(await list.locator('li').count(), 2);
  await list.getByRole('button', {name:'编辑 新开发机'}).click();
  await page.click('#profile-delete');
  await page.click('#dialog-confirm');
  await list.waitFor();
  assert.equal(await list.locator('li').count(), 1);
  assert.equal(await list.locator('li[aria-current]').getAttribute('data-id'), 'default');
  assert.deepEqual((await api('config')).config.profiles, []);
  await page.keyboard.press('Escape');
  assert.ok(await page.locator('#modal-profiles').isHidden());
  assert.deepEqual(errors, []);
});

test('history settings validate collapsed fields, apply live and keep recent views', options, async t => {
  const {page, api, data, errors} = await desktop(t);
  const a = await api('workspaces', {kind:'shell', title:'First', local_cwd:data});
  const b = await api('workspaces', {kind:'shell', title:'Second', local_cwd:data});
  const c = await api('workspaces', {kind:'shell', title:'Third', local_cwd:data});
  const activate = async (id:string) => {
    await page.evaluate('activateWorkspace(' + JSON.stringify(id) + ')');
    await page.waitForSelector('.xterm-helper-textarea:focus');
  };
  await page.reload();
  await page.waitForSelector('.term-view');
  await activate(a.workspace.id);
  const term = 'views.get(' + JSON.stringify(a.terminal.id) + ').term';
  await page.evaluate('window.originalTerm = ' + term);
  await page.click('#btn-config');
  const form = page.locator('#config-form');
  const lines = form.getByLabel('终端历史行数');
  const cache = form.getByLabel('会话输出缓存');
  const keep = form.getByLabel('后台保留视图');
  const advanced = form.locator('#config-advanced summary');
  await form.waitFor();
  assert.equal(await form.locator('details[open]').count(), 0);
  assert.ok(await form.getByLabel('默认本地终端').isVisible());
  assert.ok(await form.getByLabel('终端换行快捷键').isVisible());
  assert.ok(await form.getByLabel('远端上传目录').isHidden());
  await form.locator('#config-other summary').click();
  assert.ok(await form.getByLabel('远端上传目录').isVisible());
  await advanced.click();
  assert.equal(await lines.inputValue(), '50000');
  assert.equal(await cache.inputValue(), '16');
  assert.equal(await keep.inputValue(), '2');
  await lines.fill('9999');
  await advanced.click();
  await page.click('#config-save');
  await page.waitForSelector('#config-advanced[open] input[data-key=terminal_scrollback]:focus');
  assert.match(await page.innerText('#config-msg'), /终端历史行数/);
  await lines.fill('12000');
  await cache.fill('65');
  await page.click('#config-save');
  assert.match(await page.innerText('#config-msg'), /会话输出缓存/);
  await cache.fill('3');
  await keep.selectOption('1');
  await page.click('#config-save');
  await page.waitForSelector('#config-msg.ok');
  assert.ok(await lines.isVisible());
  const {config} = await api('config');
  assert.equal(config.terminal_scrollback, 12000);
  assert.equal(config.terminal_buffer_mb, 3);
  assert.ok(!('terminal_background_views' in config));
  assert.equal(await page.evaluate('originalTerm.options.scrollback'), 12000);
  await page.keyboard.press('Escape');
  await activate(b.workspace.id);
  await activate(a.workspace.id);
  assert.equal(await page.evaluate(term + ' === originalTerm'), true);
  await activate(b.workspace.id);
  await activate(c.workspace.id);
  assert.equal(await page.evaluate('views.size'), 2);
  assert.equal(await page.evaluate('views.has(' + JSON.stringify(a.terminal.id) + ')'), false);
  assert.ok((await api('state')).terminals[a.terminal.id].alive);
  await page.reload();
  await page.waitForFunction('[...views.values()][0]?.term.options.scrollback === 12000');
  await page.click('#btn-config');
  await form.waitFor();
  assert.equal(await form.locator('details[open]').count(), 0);
  await advanced.click();
  assert.equal(await keep.inputValue(), '1');
  assert.equal(await cache.inputValue(), '3');
  assert.deepEqual(errors, []);
});

test('Codex turns follow the theme across reconnects without changing shell colors or copied text', options, async t => {
  const {page, errors} = await desktop(t);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const term = (id:string) => ({id, kind:id, title:id, workspace_id:'w', alive:true, state:'idle', spec:{}});
  const leaf = (id:string) => ({type:'leaf', id:'pane-' + id, active:0, tabs:[id]});
  const snap = {active_workspace:'w', notifications:[], terminals:{codex:term('codex'),shell:term('shell')},
    workspaces:[{id:'w', name:'Colors', layout:{type:'split',dir:'col',ratio:.5,a:leaf('codex'),b:leaf('shell')}}]};
  const first = Buffer.from('\x1b[38;2;238;238;238;48;2;68;68;68m› 中文\x1b[0m\r\n\x1b[38;5;147;48;');
  const all = Buffer.concat([first, Buffer.from('5;238m[Image #1]\x1b[0m\r\n\x1b[38;5;1;49mError\x1b[0m\r\n' +
    '\x1b[4m\x1b[38;5;111;49mLink\x1b[0m\r\n\x1b[38;5;223;49mModel\x1b[0m')]);
  await page.route('**/api/state', route => route.fulfill({json:snap}));
  await page.routeWebSocket('**/ws/state', ws => ws.send(JSON.stringify({type:'state', state:snap})));
  const codex: import('playwright-core').WebSocketRoute[] = [];
  for (const id of ['codex', 'shell']) {
    await page.routeWebSocket('**/ws/terminal/' + id, ws => {
      if (id === 'codex') codex.push(ws);
      const data = id === 'codex' && codex.length === 1 ? first : all;
      ws.send(JSON.stringify({type:'init', terminal:{...term(id), output_stream:id,buffer_start:0,buffer_length:data.length}}));
      ws.send(data);
    });
  }
  await page.addInitScript('if (window === window.top) localStorage.setItem("cmux-win:renderer", "windows");' +
    'window.paints=[];window.cmuxDesktop={api:{render:async r=>{paints.push(r);' +
    'if(r.kind==="layout")return {cols:68,rows:10,selectionOverlay:true,nativeViewport:true};return true}}}');
  await page.reload();
  await page.waitForFunction('views.get("codex")?.term.buffer.active.getLine(0)?.translateToString(true) === "› 中文"');
  await page.evaluate('window.chat=views.get("codex").term;window.shell=views.get("shell").term;chat.focus();chat.select(0,0,6)');
  await codex[0].close();
  await page.waitForFunction('chat.buffer.active.getLine(1).translateToString(true)==="[Image #1]"');
  assert.equal(await page.evaluate('chat.buffer.active.getLine(0).getCell(0).getBgColor()'), 0);
  assert.equal(await page.evaluate('shell.buffer.active.getLine(0).getCell(0).getBgColor()'), 0x444444);
  assert.equal(await page.evaluate('chat.options.theme.black'), '#172236');
  await page.click('#btn-theme');
  await page.waitForFunction('paints.some(r=>r.kind==="layout" && r.layout.palette[0]===0xfcf9f7 && r.layout.palette[3]===0xfcede4)');
  assert.equal(await page.evaluate('chat.options.theme.black'), '#e4edfc');
  assert.equal(await page.evaluate('chat.options.theme.background'), '#f7f9fc');
  assert.equal(await page.evaluate('chat.options.theme.red'), '#a43e4e');
  assert.equal(await page.evaluate('shell.options.theme.background'), '#ffffff');
  assert.deepEqual(await page.evaluate('[chat,shell].map(term=>[2,3,4].map(i=>term.buffer.active.getLine(i).getCell(0).getFgColor()))'),
    [[1,4,3],[1,111,223]]);
  assert.equal(await page.evaluate('shell.options.theme.black'), '#263042');
  assert.equal(await page.evaluate('chat.getSelection()'), '› 中文');
  await page.evaluate('chat.focus()');
  await page.keyboard.press('Control+c');
  await waitFor(async () => await page.evaluate(() => navigator.clipboard.readText()) === '› 中文');
  assert.equal(codex.length, 2);
  await page.waitForFunction('paints.some(r=>r.kind==="output" && r.data.includes("[Image #1]") && r.data.includes("\\x1b[34;40m"))');
  assert.deepEqual(errors, []);
});

test('rebuilding a trimmed Codex view hides intermediate screens and restores wheel input', options, async t => {
  const {page, errors} = await desktop(t);
  const term = {id:'screen', workspace_id:'w', title:'Codex', kind:'codex', alive:true, state:'idle', spec:{}};
  const snap = {active_workspace:'w', terminals:{screen:term}, notifications:[], workspaces:[{
    id:'w', name:'Codex', layout:{type:'leaf', id:'leaf', active:0, tabs:['screen']},
  }]};
  const previous = Buffer.from('PREVIOUS');
  const latest = Buffer.from('\x1b[2J\x1b[HLATEST');
  const bytes = previous.length + latest.length;
  const inputs: string[] = [];
  let socket!: import('playwright-core').WebSocketRoute;
  await page.route('**/api/state', route => route.fulfill({json:snap}));
  await page.routeWebSocket('**/ws/state', ws => ws.send(JSON.stringify({type:'state', state:snap})));
  await page.routeWebSocket('**/ws/terminal/screen', ws => {
    socket = ws;
    ws.onMessage(value => {
      const msg = JSON.parse(value.toString());
      if (msg.type === 'input') inputs.push(msg.data);
    });
    ws.send(JSON.stringify({type:'init', terminal:{...term, output_stream:'live', buffer_start:2048,
      buffer_length:bytes, replay_modes:[1049,1003,1006,2004]}}));
    ws.send(previous);
  });
  await page.addInitScript(`if (window === window.top) {
    window.paints = [];
    window.cmuxDesktop = {api:{render:async r => {
      if (r.kind === 'layout') {
        window.shown = !r.layout.hidden;
        return {cols:80,rows:24,selectionOverlay:true,nativeViewport:true};
      }
      if (r.kind === 'output') {
        paints.push({visible:shown,data:r.data});
        if (r.data.includes('LATEST')) await new Promise(resolve => window.releasePaint = resolve);
      }
      return true;
    }}};
  }`);
  const screen = page.locator('.term-view .xterm');
  const view = 'views.get("screen").term';
  for (const native of [false, true]) {
    await page.evaluate(mode => localStorage.setItem('cmux-win:renderer', mode), native ? 'windows' : 'xterm');
    await page.reload();
    await page.waitForFunction(view + '?.buffer.active.getLine(0)?.translateToString(true) === "PREVIOUS"');
    await page.waitForTimeout(80);
    assert.equal(await screen.evaluate(el => getComputedStyle(el).opacity), '0');
    if (native) {
      await page.waitForFunction('paints.some(p => p.data.includes("PREVIOUS"))');
      assert.equal(await page.evaluate('paints.some(p => p.visible)'), false);
    }
    // Reconnecting halfway through a snapshot must not unmask it or replay
    // the prefix again. The server repeats the already accepted bytes.
    const interrupted = socket;
    await interrupted.close();
    await waitFor(() => socket !== interrupted);
    assert.equal(await screen.evaluate(el => getComputedStyle(el).opacity), '0');
    socket.send(latest);
    if (native) {
      await page.waitForFunction('window.releasePaint');
      assert.equal(await page.evaluate('window.shown'), false);
      assert.equal(await page.evaluate('paints.map(p => p.data).join("").split("PREVIOUS").length'), 2);
      await page.evaluate('releasePaint()');
      await page.waitForFunction('window.shown');
    }
    await page.waitForFunction('getComputedStyle(document.querySelector(".term-view .xterm")).opacity === "1"');
    assert.equal(await page.evaluate(view + '.buffer.active.getLine(0).translateToString(true)'), 'LATEST');
    assert.equal(await page.evaluate(view + '.buffer.active.type'), 'alternate');
    assert.equal(await page.evaluate(view + '.modes.bracketedPasteMode'), true);
    inputs.length = 0;
    await screen.hover();
    await page.mouse.wheel(0, -120);
    await waitFor(() => inputs.some(data => data.startsWith('\x1b[<64;')));
    socket.send(Buffer.from('\x1b[?1003;1006;1049;2004l'));
    await page.waitForFunction(view + '.buffer.active.type === "normal" && ' + view + '.modes.mouseTrackingMode === "none"');
  }
  assert.deepEqual(errors, []);
});

async function xtermOnly(t: TestContext, history: Buffer, sizes?: number[][], backend?: 'conpty') {
  const {page, errors} = await desktop(t);
  const term = {id:'plain', workspace_id:'w', title:backend ? 'PowerShell' : 'Codex',
    kind:backend ? 'shell' : 'codex', alive:true, state:'idle', spec:{}};
  const snap = {active_workspace:'w', terminals:{plain:term}, notifications:[], workspaces:[{
    id:'w', name:'Codex', layout:{type:'leaf', id:'leaf', active:0, tabs:['plain']},
  }]};
  const resizes: number[][] = [];
  const inputs: string[] = [];
  let socket!: import('playwright-core').WebSocketRoute;
  let metadata: Record<string, unknown> = {};
  await page.route('**/api/state', route => route.fulfill({json:snap}));
  await page.routeWebSocket('**/ws/state', ws => ws.send(JSON.stringify({type:'state', state:snap})));
  await page.routeWebSocket('**/ws/terminal/plain', ws => {
    socket = ws;
    ws.onMessage(raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === 'resize') resizes.push([frame.cols, frame.rows]);
      if (frame.type === 'input') inputs.push(frame.data);
    });
    ws.send(JSON.stringify({type:'init', terminal:{...term, output_stream:'plain', buffer_start:0,
      buffer_length:history.length, replay_sizes:sizes, pty_backend:backend, ...metadata}}));
    for (let i=0; i<history.length; i+=65536) ws.send(history.subarray(i, i+65536));
  });
  await page.evaluate(() => localStorage.setItem('cmux-win:renderer', 'xterm'));
  await page.reload();
  await page.waitForFunction('views.get("plain")?.term.options.disableStdin === false');
  assert.equal(await page.locator('.term-view[data-renderer]').count(), 0);
  const reconnect = async (snapshot: string, next: Record<string, unknown>) => {
    history = Buffer.from(snapshot);
    metadata = next;
    const previous = socket;
    await previous.close();
    await waitFor(() => socket !== previous);
  };
  return {page, errors, resizes, inputs, reconnect, send:(s:string) => socket.send(Buffer.from(s))};
}

test('xterm keeps history selection local until returning to a mouse-aware prompt', options, async t => {
  const history = Array.from({length:200}, (_, i) => 'row-'+i+' terminal history\r\n').join('');
  const {page, errors, inputs} = await xtermOnly(t, Buffer.from(history+'\x1b[?1003;1006h'));
  const term = 'views.get("plain").term';
  const [cols, rows] = await page.evaluate<number[]>('['+term+'.cols,'+term+'.rows]');
  const box = (await page.locator('.xterm-screen').boundingBox())!;
  await page.evaluate(term+'.scrollToLine(50)');
  await page.waitForFunction('document.querySelector(".xterm-rows").innerText.startsWith("row-50 ")');
  const x = box.x + 0.1 * box.width / cols, y = box.y + 0.5 * box.height / rows;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 6 * box.width / cols, y, {steps:3});
  await page.mouse.up();
  assert.equal(await page.evaluate(term+'.buffer.active.viewportY'), 50);
  assert.equal(await page.evaluate(term+'.getSelection()'), 'row-50');
  assert.equal(inputs.length, 0);
  await page.evaluate(term+'.clearSelection();'+term+'.scrollToBottom()');
  await page.mouse.click(x, y);
  await waitFor(() => inputs.some(s => s.startsWith('\x1b[<0;')));
  assert.deepEqual(errors, []);
});

test('xterm discards pending output and incomplete control sequences only on stream replacement', options, async t => {
  const {page, errors, inputs, send, reconnect} = await xtermOnly(t, Buffer.alloc(0), undefined, 'conpty');
  const term = 'views.get("plain").term';
  const lines = page.locator('.xterm-rows');
  await page.evaluate(term+'.parser.registerOscHandler(9001, () => new Promise(resolve => { window.releaseOld = () => resolve(true) }))');
  send('\x1b]9001;hold\x07Old prompt\r\n\x1b[?25l\x1b[3');
  await page.waitForFunction('!!window.releaseOld');
  await reconnect('New prompt', {output_stream:'replacement'});
  await page.waitForSelector('.term-view[aria-busy=true]');
  await page.evaluate('releaseOld()');
  await page.waitForFunction('document.querySelector(".xterm-rows").innerText.includes("ew prompt")');
  assert.equal((await lines.innerText()).trim(), 'New prompt');
  await page.waitForSelector('.xterm-cursor');
  // A same-stream reconnect must finish a split escape instead of resetting.
  send('\x1b[3');
  await reconnect('New prompt\x1b[31mOK', {output_stream:'replacement'});
  await page.waitForFunction('document.querySelector(".xterm-rows").innerText.includes("OK")');
  assert.equal((await lines.innerText()).trim(), 'New promptOK');
  assert.deepEqual(inputs, []);
  assert.deepEqual(errors, []);
});

test('xterm restores wrap, cursor visibility and arrow keys after the history prefix was evicted', options, async t => {
  const {page, errors, inputs, reconnect, send} = await xtermOnly(t, Buffer.alloc(0));
  const term = 'views.get("plain").term';
  const width = await page.evaluate<number>(term+'.cols');
  await reconnect('old border'.padEnd(width+3, '─')+'\r\x1b[2KResult', {
    buffer_start:65536, replay_modes:[1], replay_modes_off:[7,25],
  });
  await page.waitForFunction('document.querySelector(".xterm-rows").innerText.includes("Result")');
  assert.equal((await page.innerText('.xterm-rows')).trim(), 'Result');
  assert.equal(await page.locator('.xterm-cursor').count(), 0);
  await page.evaluate(term+'.focus()');
  await page.keyboard.press('ArrowUp');
  await waitFor(() => inputs.length > 0);
  assert.deepEqual(inputs, ['\x1bOA']);
  send('\x1b[?7;25h\x1b[?1l');
  await page.waitForSelector('.xterm-cursor');
  assert.equal(await page.evaluate(term+'.modes.wraparoundMode'), true);
  assert.deepEqual(errors, []);
});

test('xterm erases full-width prompts containing split emoji clusters without leaving extra rows', options, async t => {
  const {page, errors, send} = await xtermOnly(t, Buffer.alloc(0), undefined, 'conpty');
  const term = 'views.get("plain").term';
  const width = await page.evaluate<number>(term+'.cols');
  const border = '╭'+'─'.repeat(width-2)+'╮';
  // Each prompt is exactly one terminal row. Split inside the emoji sequence,
  // then clear both rows using the cursor movement of a normal-screen TUI.
  for (const [first, last] of [['👩🏽‍','💻'], ['👍','🏼'], ['👨‍👩‍','👧‍👦'], ['⚠','️']]) {
    send(border+'\r\n│ 中文 '+first);
    send(last+' '.repeat(width-10)+'│\x1b[1A\r\x1b[2Kcommand\r\n\x1b[2K');
  }
  send('中文 👩🏽‍💻 ⚠️ e\u0301 OK');
  await page.waitForFunction('document.querySelector(".xterm-rows").innerText.includes("OK")');
  const lines = (await page.innerText('.xterm-rows')).trim().split('\n');
  assert.deepEqual(lines, ['command','command','command','command','中文 👩🏽‍💻 ⚠️ e\u0301 OK']);
  await page.evaluate(term+'.select(5,4,5)');
  assert.equal(await page.evaluate(term+'.getSelection()'), '👩🏽‍💻 ⚠️');
  assert.deepEqual(errors, []);
});

test('xterm keeps the last complete frame during a split transcript repaint, even past one second', options, async t => {
  const {page, errors, send, resizes} = await xtermOnly(t, Buffer.alloc(0), undefined, 'conpty');
  const lines = (from:number, count:number) =>
    Array.from({length:count}, (_, i) => 'history-' + (from+i) + ' 中文\r\n').join('');
  const rows = page.locator('.xterm-rows');
  send(lines(0,300) + 'PREVIOUS');
  await rows.filter({hasText:'PREVIOUS'}).waitFor();
  const sizeCount = resizes.length;
  // Observe DOM paints, not just the parsed buffer after the last packet.
  await rows.evaluate(el => {
    const w = Object.assign(window, {checkFrame:0, incomplete:0});
    const sample = () => {
      if (!/PREVIOUS|COMPLETE/.test(el.textContent || '')) w.incomplete++;
      w.checkFrame = requestAnimationFrame(sample);
    };
    sample();
  });
  send('\x1b[?20');
  send('26h\x1b[2J\x1b[H\x1b[3J' + lines(0,100));
  for (let i=1; i<=4; i++) {
    // An active redraw outlives xterm's internal one-second sync timeout.
    await page.waitForTimeout(300);
    send(lines(100*i,100));
  }
  await page.waitForFunction('views.get("plain").term.buffer.active.baseY > 400');
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const beforeEnd = await rows.innerText();
  send('COMPLETE\x1b[?2026l');
  await rows.filter({hasText:'COMPLETE'}).waitFor();
  assert.equal(await page.evaluate('cancelAnimationFrame(window.checkFrame); window.incomplete'), 0);
  assert.match(beforeEnd, /PREVIOUS/);
  assert.equal(resizes.length,sizeCount);
  assert.deepEqual(errors,[]);
});

test('xterm retains the reading position across a history rewrite and recovers a missing end marker', options, async t => {
  const body = Array.from({length:300},(_,i) => 'record-' + i + ' 中文\r\n').join('');
  const {page, errors, send} = await xtermOnly(t,Buffer.from(body+'PROMPT'));
  const term = 'views.get("plain").term';
  const rows = page.locator('.xterm-rows');
  await page.evaluate(term+'.scrollToLine(80)');
  await page.waitForFunction('document.querySelector(".xterm-rows").innerText.startsWith("record-80 ")');
  const clear = '\x1b[2J\x1b[H\x1b[3J';
  send('\x1b[?2026h' + clear + body.replace('record-5 ','changed-5 ') + 'NEW PROMPT\x1b[?2026l');
  await page.waitForFunction(term+'.buffer.active.getLine(300)?.translateToString(true) === "NEW PROMPT"');
  assert.equal(await page.evaluate(term+'.buffer.active.viewportY'),80);
  assert.match(await rows.innerText(), /^record-80 /);
  // The parsed buffer is now much shorter than the visible one. Wheel input
  // should still be relative to record 80, not the new buffer's first row.
  await page.locator('.xterm-screen').hover();
  const cut = body.indexOf('record-20 ');
  send('\x1b[?2026h' + clear + body.slice(0,cut));
  await page.waitForFunction(term+'.modes.synchronizedOutputMode');
  await page.mouse.wheel(0,-120);
  await page.waitForFunction('views.get("plain").readingPosition().line === 77',null,{timeout:2000});
  send(body.slice(cut) + 'NEW PROMPT\x1b[?2026l');
  await page.waitForFunction('document.querySelector(".xterm-rows").innerText.startsWith("record-77 ")');
  assert.equal(await page.evaluate(term+'.buffer.active.viewportY'),77);
  await page.evaluate(term+'.focus()');
  send('\x1b[?2026h' + clear + body.slice(0,cut));
  await page.waitForFunction(term+'.modes.synchronizedOutputMode');
  await page.keyboard.press('x');
  send(body.slice(cut) + 'LIVE PROMPT\x1b[?2026l');
  await rows.filter({hasText:'LIVE PROMPT'}).waitFor({timeout:2500});
  const width = await page.evaluate<number>(term+'.cols');
  send('\x1b[?2026h' + clear + 'MISSING END');
  await page.waitForFunction(term+'.modes.synchronizedOutputMode');
  await page.setViewportSize({width:930,height:805});
  await rows.filter({hasText:'MISSING END'}).waitFor({timeout:3000});
  await page.waitForFunction(term+'.cols !== '+width,null,{timeout:2000});
  send('\r\nLIVE AGAIN');
  await rows.filter({hasText:'LIVE AGAIN'}).waitFor();
  assert.deepEqual(errors,[]);
});

test('xterm coalesces unmarked history purges without holding ordinary clears or alternate screens', options, async t => {
  const {page, errors, send} = await xtermOnly(t,Buffer.from('history\r\n'.repeat(150)+'PREVIOUS'));
  const rows = page.locator('.xterm-rows');
  const clear = '\x1b[2J\x1b[H';
  await rows.filter({hasText:'PREVIOUS'}).waitFor();
  // Record inside the parser event so test-runner latency cannot exhaust
  // the short idle window before the assertion.
  await page.evaluate('window.midPurge = new Promise(resolve => {'+
    'const term = views.get("plain").term; const sub = term.onWriteParsed(() => {'+
    'if (term.buffer.active.getLine(0)?.translateToString(true) !== "old history") return;'+
    'sub.dispose(); resolve(document.querySelector(".xterm-rows").innerText); }); }); void 0');
  send(clear + '\x1b[3J' + 'old history\r\n'.repeat(100));
  assert.match(await page.evaluate<string>('window.midPurge'), /PREVIOUS/);
  send('final history\r\n'.repeat(100) + 'READY');
  await rows.filter({hasText:'READY'}).waitFor({timeout:2000});
  send(clear + 'PROGRESS');
  await rows.filter({hasText:'PROGRESS'}).waitFor();
  assert.equal(await page.evaluate('views.get("plain").repaint.active'),false);
  send(clear + '\x1b[3J\x1b[?1049h' + clear + 'ALTERNATE');
  await rows.filter({hasText:'ALTERNATE'}).waitFor();
  assert.equal(await page.evaluate('views.get("plain").repaint.active'),false);
  assert.deepEqual(errors,[]);
});

test('xterm finishes a live Kimi-style redraw before narrowing the grid', options, async t => {
  const {page, errors, inputs, resizes, send} = await xtermOnly(t, Buffer.alloc(0), undefined, 'conpty');
  const term = 'views.get("plain").term';
  await page.setViewportSize({width:1740, height:805});
  await page.waitForFunction(term+'.cols > 130');
  const width = await page.evaluate<number>(term+'.cols');
  const edge = '─'.repeat(width - 2);
  const box = ['╭'+edge+'╮','│ › █'.padEnd(width - 1)+'│','╰'+edge+'╯',
    'Never Ask'.padEnd(width-8)+'sessions','context: 42%'.padStart(width)];
  const cursor = '\x1b[3A\x1b[5G\x1b[?25l';
  send('history\r\n'.repeat(55) + ['Working', ...box].join('\r\n') + cursor);
  await page.waitForFunction('document.querySelector(".xterm-rows").innerText.includes("Working")');
  // A split synchronized repaint can outlive an individual WebSocket message.
  send('\x1b[?2026h');
  await page.waitForFunction(term+'.modes.synchronizedOutputMode');
  const before = resizes.length;
  await page.setViewportSize({width:1110, height:805});
  await page.setViewportSize({width:940, height:805});
  await page.evaluate('fitAllViews()');
  const result = ['Ran a command','  cwd: D:/','  … (25 rows)','','Tip',...box];
  send('\x1b[2A\r' + result.map(line => '\x1b[2K'+line).join('\r\n') + '\x1b[?2026l' + cursor);
  await page.waitForFunction(term+'.cols < 100 && document.querySelector(".xterm-rows").innerText.includes("Ran a command")');
  const text = await page.innerText('.xterm-rows');
  assert.equal(text.split('│ › █').length - 1, 1);
  assert.equal(text.split('Never Ask').length - 1, 1);
  assert.doesNotMatch(text, /Working/);
  await waitFor(() => resizes.length > before);
  assert.equal(resizes.length - before, 1);
  // A missing end marker must not permanently lock the size.
  send('\x1b[?2026h');
  await page.waitForFunction(term+'.modes.synchronizedOutputMode');
  await page.setViewportSize({width:1740, height:805});
  await page.waitForFunction(term+'.cols === '+width);
  send('\x1b[?2026l');
  assert.deepEqual(inputs, []);
  assert.deepEqual(errors, []);
});

test('xterm waits for outstanding writes even without synchronized output markers', options, async t => {
  const {page, errors, send} = await xtermOnly(t, Buffer.alloc(0), undefined, 'conpty');
  const term = 'views.get("plain").term';
  const width = await page.evaluate<number>(term+'.cols');
  // Hold a parser callback open across two paints to model a busy terminal.
  await page.evaluate(`{
    const view = views.get('plain');
    view.term.parser.registerOscHandler(9001, () => new Promise(resolve => {
      window.finishWrite = () => resolve(true);
    }));
  }`);
  send('Old prompt'.padEnd(width-1) + '\x1b]9001;hold\x07\r\x1b[2KResult\r\nNew prompt');
  await page.waitForFunction('!!window.finishWrite');
  await page.evaluate(`{
    const view = views.get('plain');
    view.el.style.width = '50%';
    view.fit();
  }`);
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  assert.equal(await page.evaluate(term+'.cols'), width);
  await page.evaluate('finishWrite()');
  await page.waitForFunction(term+'.cols < '+width+' && document.querySelector(".xterm-rows").innerText.includes("New prompt")');
  const text = await page.innerText('.xterm-rows');
  assert.doesNotMatch(text, /Old prompt/);
  assert.match(text, /Result/);
  assert.deepEqual(errors, []);
});

test('xterm keeps the ConPTY screen origin when a full viewport grows', options, async t => {
  const {page, errors, send} = await xtermOnly(t, Buffer.alloc(0), undefined, 'conpty');
  const term = 'views.get("plain").term';
  const rows = await page.evaluate<number>(term+'.rows');
  send('history\r\n'.repeat(65) + 'Working\r\n› █\r\nNever Ask');
  await page.waitForFunction('document.querySelector(".xterm-rows").innerText.includes("Working")');
  const base = await page.evaluate<number>(term+'.buffer.active.baseY');
  await page.setViewportSize({width:1050, height:985});
  await page.waitForFunction(term+'.rows > '+(rows+6));
  // ConPTY repaints using coordinates relative to the original top row.
  send('\x1b['+(rows-2)+';1H\x1b[2KRan a command\r\n\x1b[2K› █\r\n\x1b[2KNever Ask');
  await page.waitForFunction('document.querySelector(".xterm-rows").innerText.includes("Ran a command")');
  const text = await page.innerText('.xterm-rows');
  assert.equal(text.split('Never Ask').length - 1, 1);
  assert.doesNotMatch(text, /Working/);
  assert.equal(await page.evaluate(term+'.buffer.active.baseY'), base);
  assert.deepEqual(errors, []);
});

test('xterm alone keeps the same Chinese history in view during output, mouse motion and reflow', options, async t => {
  const rows = Array.from({length:12000}, (_, i) => 'R'+i+'  '+'长时间运行稳定性'.repeat(6)+'\r\n');
  const {page, errors, inputs, send} = await xtermOnly(t,
    Buffer.from(rows.join('')+'\x1b[?1003;1006h'), [[0,140,32]]);
  const term = 'views.get("plain").term';
  const first = 'document.querySelector(".xterm-rows").firstElementChild.textContent';
  const cells = (await page.locator('.xterm-screen').boundingBox())!;
  assert.ok(await page.evaluate(term+'.buffer.active.viewportY === '+term+'.buffer.active.baseY'));
  await page.evaluate(`{
    const term=${term}, b=term.buffer.active;
    for(let i=0; i<b.baseY; i++) {
      if(b.getLine(i).translateToString(true).startsWith("R3200 ")) { term.scrollToLine(i); break; }
    }
  }`);
  await page.waitForFunction(first+'.startsWith("R3200 ")');
  await page.mouse.move(cells.x+50, cells.y+50);
  const base = await page.evaluate<number>(term+'.buffer.active.baseY');
  send('tail\r\n'.repeat(250));
  await page.waitForFunction(term+'.buffer.active.baseY >= '+(base+250));
  assert.match(await page.evaluate<string>(first), /^R3200 /);
  for (const [width,height] of [[1710,905],[1050,730],[1620,840]]) {
    const originalCols = await page.evaluate<number>(term+'.cols');
    await page.setViewportSize({width, height});
    await page.waitForFunction(term+'.cols !== '+originalCols);
    await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    assert.match(await page.evaluate<string>(first), /^R3200 /);
    assert.equal(await page.evaluate(term+'.markers.length'), 0);
  }
  await page.mouse.wheel(0, -120);
  await page.waitForFunction(first+'.startsWith("R3197 ")');
  // Evict the view and narrow the workspace while it is away.
  await page.evaluate('disposeView("plain")');
  await page.setViewportSize({width:1050, height:730});
  await page.evaluate('renderLayout()');
  await page.waitForFunction(term+'.options.disableStdin === false');
  assert.match(await page.evaluate<string>(first), /^R3197 /);
  assert.deepEqual(inputs, []);
  assert.deepEqual(errors, []);
});

test('xterm coalesces a live divider drag and commits its final grid', options, async t => {
  const {page, resizes, errors} = await xtermOnly(t, Buffer.alloc(0), undefined, 'conpty');
  const term = 'views.get("plain").term';
  await waitFor(() => resizes.length > 0);
  const start = resizes.length;
  const initial = await page.evaluate<number>(term+'.cols');
  const final = await page.evaluate(async () => {
    const el = document.querySelector<HTMLElement>('.term-view')!;
    for (let i=1; i<=12; i++) {
      el.style.width = (100-i*3)+'%';
      await new Promise<void>(done => requestAnimationFrame(() => done()));
    }
    return el.clientWidth;
  });
  assert.ok(final > 0);
  const target = await page.evaluate<number>('views.get("plain").fitAddon.proposeDimensions().cols');
  assert.ok(target < initial);
  await waitFor(() => resizes.at(-1)?.[0] === target);
  assert.equal(await page.evaluate(term+'.cols'),target);
  assert.ok(resizes.length - start <= 3, 'sent '+(resizes.length-start)+' resizes for one drag');
  assert.deepEqual(errors,[]);
});

test('xterm alone replays overwritten prompts at their original widths after a cold switch', options, async t => {
  const wide = Buffer.from('› 现在的能力如何？'+' '.repeat(120)+'\r\x1b[2KP0 长时间运行稳定性\r\n');
  // At 32 columns the tail wraps. Erase it first and then the row above it.
  const narrow = Buffer.from('› 待清除'+' '.repeat(30)+'\r\x1b[2K\x1b[1A\r\x1b[2KP1 历史记录\r\n');
  // A long drag used to evict the early widths while the original bytes
  // were still in history. Their row erases then missed the wrapped prompt.
  const redraw = Buffer.from('\x1b[0m');
  const drag = Array.from({length:64},(_, i) =>
    [wide.length+narrow.length+i*redraw.length, 160+i, 40]);
  const data = Buffer.concat([wide, narrow, ...drag.map(() => redraw), Buffer.from('完成')]);
  const sizes = [[0,155,24], [wide.length,32,24], ...drag];
  const {page, resizes, errors} = await xtermOnly(t, data, sizes);
  const check = async () => {
    await page.waitForFunction('document.querySelector(".xterm-rows")?.innerText.includes("完成")');
    const text = await page.innerText('.xterm-rows');
    assert.doesNotMatch(text, /现在的能力如何|待清除/);
    assert.deepEqual(text.split('\n').map(s => s.trim()).filter(Boolean), ['P0 长时间运行稳定性','P1 历史记录','完成']);
  };
  await check();
  await page.setViewportSize({width:1250, height:830});
  await page.evaluate('disposeView("plain"); renderLayout()');
  await page.waitForFunction('views.get("plain")?.term.options.disableStdin === false');
  await check();
  assert.ok(resizes.length > 0);
  assert.ok(resizes.every(([cols, rows]) => !sizes.some(([,c,r]) => cols===c && rows===r)));
  assert.deepEqual(errors, []);
});

test('xterm restores a real PTY after a wide prompt was erased and the window narrowed', options, async t => {
  const {page, api, data, errors} = await desktop(t);
  await writeFile(join(data, 'rewrite.cjs'), [
    'const width = process.stdout.columns;',
    'process.stdout.write("STALE-PROMPT".padEnd(width - 1) + "\\r\\x1b[2K" + "ROW-STABLE-" + width + "\\r\\n");',
  ].join('\n'));
  await page.setViewportSize({width:1660,height:900});
  const {terminal} = await api('workspaces', {kind:'shell', local_cwd:data});
  await page.reload();
  const term = 'views.get('+JSON.stringify(terminal.id)+')?.term';
  await page.waitForFunction(term+'?.options.disableStdin === false && '+term+'.cols > 110');
  assert.equal(await page.evaluate(term+'.options.windowsPty.backend'), process.platform === 'win32' ? 'conpty' : undefined);
  const width = await page.evaluate<number>(term+'.cols');
  await api('terminals/'+terminal.id+'/input', {data:'node rewrite.cjs\r'});
  const visible = page.locator('.xterm-rows');
  await page.waitForFunction('document.querySelector(".xterm-rows").innerText.includes("ROW-STABLE-'+width+'")');
  assert.doesNotMatch(await visible.innerText(), /STALE-PROMPT/);
  await page.setViewportSize({width:970,height:730});
  await page.waitForFunction(term+'.cols < 100');
  // Use the same eviction and attachment path as a cold workspace switch.
  await page.evaluate('disposeView('+JSON.stringify(terminal.id)+'); renderLayout()');
  await page.waitForFunction(term+'?.options.disableStdin === false');
  const text = await visible.innerText();
  assert.doesNotMatch(text, /STALE-PROMPT/);
  assert.equal(text.split('ROW-STABLE-'+width).length, 2);
  assert.deepEqual(errors, []);
});

test('large terminal replay restores the saved line and allows scrolling past WT history', options, async t => {
  const {page, errors} = await desktop(t);
  const term = {id:'large', workspace_id:'w', title:'Replay', kind:'shell', alive:true, state:'idle', spec:{}};
  const snap = {active_workspace:'w', terminals:{large:term}, notifications:[], workspaces:[{
    id:'w', name:'Replay', layout:{type:'leaf', id:'leaf', active:0, tabs:['large']},
  }]};
  // More than 2 MiB of raw output, with many color updates per display row.
  const raw = Buffer.from(Array.from({length:16000}, (_, i) =>
    'row' + i + ' ' + '\x1b[38;2;144;133;222m字\x1b[0m'.repeat(7) + '\r\n').join(''));
  await page.route('**/api/state', route => route.fulfill({json:snap}));
  await page.route('**/api/status', route => route.fulfill({json:{terminal_scrollback:20000}}));
  await page.routeWebSocket('**/ws/state', ws => ws.send(JSON.stringify({type:'state', state:snap})));
  await page.routeWebSocket('**/ws/terminal/large', ws => {
    ws.send(JSON.stringify({type:'init', terminal:{...term, output_stream:'stream', buffer_start:0,
      buffer_length:raw.length, terminal_scrollback:20000}}));
    for (let i = 0; i < raw.length; i += 65536) ws.send(raw.subarray(i, i + 65536));
  });
  await page.addInitScript('if (window === window.top) localStorage.setItem("cmux-win:renderer", "windows");' +
    'window.paint = {length:0,closed:0}; window.cmuxDesktop = {api:{render:async r => {' +
    'if(r.kind==="layout") return {cols:82,rows:24,selectionOverlay:true,nativeViewport:true,historyRows:9001};' +
    'if(r.kind==="output"){paint.length+=r.data.length;return {historyRows:9001}}' +
    'if(r.kind==="close")paint.closed++;return true;}}}');
  await page.reload();
  const termPath = 'views.get("large").term';
  await page.waitForFunction(termPath + '.buffer.active.getLine(15999)?.translateToString(true).startsWith("row15999 ")',
    null, {timeout:20000});
  await page.waitForFunction('paint.length === ' + raw.toString().length);
  const native = page.locator('.term-view[data-renderer=windows]');
  await native.waitFor();
  await page.evaluate(termPath + '.scrollToLine(2000)');
  await native.waitFor({state:'hidden'});
  assert.equal(await page.evaluate(termPath + '.buffer.active.viewportY'), 2000);
  assert.match(await page.evaluate<string>(termPath + '.buffer.active.getLine(2000).translateToString(true)'), /^row2000 字{7}$/);
  assert.equal(await page.evaluate('paint.closed'), 0);
  await page.evaluate(termPath + '.scrollToBottom()');
  await native.waitFor();
  // Evict twice before the first rebuild can deliver its snapshot.
  await page.evaluate(`
    views.get("large").term.scrollToLine(10000);
    for (let i = 0; i < 2; i++) { disposeView("large"); renderLayout(); }
  `);
  await page.waitForFunction(termPath + '.buffer.active.viewportY === 10000', null, {timeout:20000});
  await native.waitFor({state:'hidden'});
  await page.waitForFunction('document.querySelector(".xterm-rows").innerText.startsWith("row10000 ")');
  await page.evaluate(termPath + '.scrollToBottom()');
  await native.waitFor();
  assert.deepEqual(errors, []);
});

test('local Ctrl+V pastes once in normal shells and fullscreen TUIs, remote Ctrl+V stays raw', options, async t => {
  const {page,errors} = await desktop(t);
  await page.context().grantPermissions(['clipboard-read','clipboard-write']);
  const inputs: string[] = [];
  let socket!: import('playwright-core').WebSocketRoute;
  const term = {id:'paste', workspace_id:'w', title:'Local', kind:'shell', alive:true, state:'idle', spec:{}};
  const snap = {active_workspace:'w', terminals:{paste:term}, notifications:[], workspaces:[{
    id:'w', name:'Local',layout:{type:'leaf',id:'leaf',active:0,tabs:['paste']},
  }]};
  await page.route('**/api/state', route => route.fulfill({json:snap}));
  await page.routeWebSocket('**/ws/state',ws => ws.send(JSON.stringify({type:'state',state:snap})));
  await page.routeWebSocket('**/ws/terminal/paste',ws => {
    socket = ws;
    ws.onMessage(raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === 'input') inputs.push(frame.data);
    });
    ws.send(JSON.stringify({type:'init',terminal:term}));
  });
  await page.reload();
  await page.waitForFunction('views.has("paste") && !views.get("paste").term.options.disableStdin');
  await page.locator('.xterm-helper-textarea').focus();
  const check = async (key:string, expected:string) => {
    await page.keyboard.press(key);
    // An ordinary keystroke marks the end so duplicate paste events are visible.
    await page.keyboard.press('x');
    await waitFor(() => inputs.at(-1) === 'x');
    assert.deepEqual(inputs.splice(0), [expected,'x']);
  };
  await page.evaluate(() => navigator.clipboard.writeText('本地 hello'));
  await check('Control+v', '本地 hello');
  socket.send(Buffer.from('\x1b[?1049h\x1b[?2004h'));
  await page.waitForFunction('views.get("paste").term.modes.bracketedPasteMode');
  await page.evaluate(() => navigator.clipboard.writeText('第一行\nsecond'));
  for (const key of ['Control+v','Control+Shift+v']) {
    await check(key, '\x1b[200~第一行\rsecond\x1b[201~');
  }
  term.kind = 'ssh';
  await page.reload();
  await page.waitForFunction('views.has("paste") && !views.get("paste").term.options.disableStdin');
  await page.locator('.xterm-helper-textarea').focus();
  await check('Control+v','\x16');
  await check('Control+Shift+v','第一行\rsecond');
  assert.deepEqual(errors, []);
});

test('terminal newline shortcut matches Alt+Enter across paste modes and respects IME and settings', options, async t => {
  const {page, errors} = await desktop(t);
  const term = {id:'edit', workspace_id:'w', title:'Edit', kind:'ssh', alive:true, state:'idle', spec:{}};
  const snap = {active_workspace:'w', terminals:{edit:term}, notifications:[], workspaces:[{
    id:'w', name:'Edit', layout:{type:'leaf', id:'leaf', active:0, tabs:['edit']},
  }]};
  const inputs: string[] = [];
  let connections = 0;
  let socket!: import('playwright-core').WebSocketRoute;
  await page.route('**/api/state', route => route.fulfill({json:snap}));
  await page.routeWebSocket('**/ws/state', ws => ws.send(JSON.stringify({type:'state', state:snap})));
  await page.routeWebSocket('**/ws/terminal/edit', ws => {
    connections++;
    socket = ws;
    ws.onMessage(raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === 'input') inputs.push(frame.data);
    });
    ws.send(JSON.stringify({type:'init', terminal:term}));
  });
  await page.reload();
  await page.waitForFunction('!views.get("edit")?.term.options.disableStdin && views.has("edit")');
  const host = page.locator('.term-host');
  await host.click();
  const checkKeys = async (keys: string[], expected: string[]) => {
    for (const key of keys) await page.keyboard.press(key);
    await waitFor(() => inputs.length >= expected.length);
    assert.deepEqual(inputs.splice(0), expected);
  };
  for (const enabled of [false, true, false]) {
    socket.send(Buffer.from(enabled ? '\x1b[?2004h' : '\x1b[?2004l'));
    await page.waitForFunction('views.get("edit").term.modes.bracketedPasteMode === ' + enabled);
    await page.locator('.xterm-helper-textarea').dispatchEvent('keydown',
      {key:'Enter', shiftKey:true, isComposing:true, bubbles:true});
    await checkKeys(['Shift+Enter', 'Alt+Enter', 'Shift+Alt+Enter', 'Enter'], ['\x1b\r', '\x1b\r', '\x1b\r', '\r']);
  }
  await page.click('#btn-config');
  const shortcut = page.getByLabel('终端换行快捷键');
  assert.equal(await shortcut.inputValue(), 'shift');
  await shortcut.selectOption('ctrl');
  await page.click('#config-save');
  await page.waitForSelector('#config-msg.ok');
  await page.keyboard.press('Escape');
  await host.click();
  await checkKeys(['Control+Enter', 'Shift+Enter', 'Enter'], ['\x1b\r', '\r', '\r']);
  assert.equal(connections, 1);
  await page.reload();
  await page.click('#btn-config');
  assert.equal(await shortcut.inputValue(), 'ctrl');
  await shortcut.selectOption('off');
  await page.click('#config-save');
  await page.waitForSelector('#config-msg.ok');
  await page.keyboard.press('Escape');
  await host.click();
  await checkKeys(['Shift+Enter', 'Alt+Enter', 'Enter'], ['\r', '\x1b\r', '\r']);
  assert.deepEqual(errors, []);
});

async function clickTerminalLink(page: Page, text: string) {
  const row = page.locator('.xterm-rows > div').filter({hasText:text}).first();
  await row.waitFor();
  const rect = await row.boundingBox();
  assert.ok(rect);
  // Move across cells when returning from the confirmation dialog.
  await page.mouse.move(rect.x + 18, rect.y + rect.height / 2, {steps: 5});
  await page.waitForSelector('.xterm-cursor-pointer');
  await page.mouse.click(rect.x + 18, rect.y + rect.height / 2);
}

test('local preview follows listening ports without moving the terminal when switching tabs', options, async t => {
  const {page, api, errors} = await desktop(t);
  const server = createServer();
  let connections = 0;
  server.on('connection', () => connections++);
  t.after(() => { server.close(); });
  const listen = (port:number) => new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
  await listen(0);
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const {port} = address;
  const {workspace, terminal:a} = await api('workspaces', {kind:'shell'});
  const {terminal:b} = await api('workspaces/'+workspace.id+'/terminals', {kind:'shell'});
  const active = (id:string) => page.locator('.tab.active[data-tid="'+id+'"]');
  const select = async (id:string) => {
    await page.click('.tab[data-tid="'+id+'"]');
    await active(id).waitFor();
  };
  await active(b.id).waitFor();
  const geometry = () => page.locator('.term-host').evaluate(el => {
    const {top, height} = el.getBoundingClientRect();
    return [top,height];
  });
  const baseline = await geometry();
  const preview = page.locator('#studio-ports button');
  await api('terminals/'+a.id+'/input', {data:'echo http://localhost:'+port+'\r'});
  await waitFor(async () => (await api('state')).terminals[a.id].preview_urls.length === 1);
  assert.equal(await preview.count(), 0);
  await select(a.id);
  assert.equal(await preview.innerText(), 'localhost:'+port);
  assert.deepEqual(await geometry(), baseline);
  await select(b.id);
  assert.equal(await preview.count(), 0);
  assert.deepEqual(await geometry(), baseline);
  await select(a.id);
  await new Promise<void>(resolve => server.close(() => resolve()));
  await preview.waitFor({state:'detached'});
  assert.equal((await api('state')).terminals[a.id].alive, true);
  assert.deepEqual(await geometry(), baseline);
  await listen(port);
  await preview.waitFor();
  assert.deepEqual(await geometry(), baseline);
  assert.equal(connections, 0);
  assert.deepEqual(errors, []);
});

test('a service started in a local shell opens inside the workbench from both terminal and port links', options, async t => {
  const {page, api, cli, data, errors} = await desktop(t);
  await api('config', {profiles:[{id:'dev',name:'开发机',ssh_target:'devbox'}],active_profile:'dev'});
  await writeFile(join(data, 'preview.cjs'), [
    'const server = require("node:http").createServer((req,res) => {',
    '  res.setHeader("Content-Type", "text/html");',
    '  res.end("<title>Local PTY</title><h1>Local service " + req.url + "</h1>");',
    '});',
    'server.listen(0, "127.0.0.1", () => console.log("http://127.0.0.1:" + server.address().port + "/view?q=1"));',
  ].join('\n'));
  const {terminal} = await api('workspaces', {kind:'shell',local_cwd:data});
  cli('send', terminal.id, 'node preview.cjs\\r');
  await waitFor(async () => (await api('state')).terminals[terminal.id].preview_urls.length > 0);
  const forwards: unknown[] = [];
  await page.route('**/api/port-forward', route => {
    forwards.push(route.request().postDataJSON());
    return route.abort();
  });
  await page.reload();
  await page.waitForFunction('window.workspaceBrowser && statusInfo.active_profile==="dev"');
  await page.evaluate('window.opened=[];window.cmuxDesktop={api:{open_external:async url=>opened.push(url)}}');
  const snapshot = async () => {
    await page.waitForSelector('#wb-screen:visible');
    assert.equal(await page.inputValue('#wb-host'), '');
    const surface = await page.inputValue('#wb-surfaces');
    const result = JSON.parse(cli('browser','snapshot','--surface',surface));
    assert.equal(result.ready_state, 'complete');
    assert.equal(result.title, 'Local PTY');
    return result.snapshot;
  };
  await clickTerminalLink(page, 'http://127.0.0.1:');
  assert.match(await snapshot(), /Local service \/view\?q=1/);
  await page.click('#wb-stop');
  await page.waitForSelector('#wb-empty:visible');
  await page.click('#wb-hide');
  await page.click('#studio-ports button');
  assert.match(await snapshot(), /Local service \//);
  assert.deepEqual(forwards, []);
  assert.deepEqual(await page.evaluate('opened'), []);
  assert.deepEqual(errors, []);
});

test('Codex-only quick preview asks before launch, keeps paths and releases its own listener', options, async t => {
  const {page, api, errors} = await desktop(t);
  const peer = {id:'peer',name:'Codex peer',remote_host:'example.invalid',remote_port:443,
    remote_ingress_host:'example.invalid',token_file:'unused-token'};
  await api('config', {profiles:[peer]});
  await page.evaluate('refreshStatus()');
  await page.click('#btn-browser');
  await page.focus('#wb-host');
  await page.selectOption('#wb-host','peer');
  const forwarded: any[] = [], closed: string[] = [];
  const binding = ['peer',['example.invalid',443,'example.invalid',true],8000];
  let release!:()=>void;
  const connecting = new Promise<void>(resolve=>{release=resolve;});
  await page.route('**/api/port-forward', async route => {
    const body = route.request().postDataJSON();
    forwarded.push(body);
    if (body.codex?.confirm) await connecting;
    return route.fulfill({json:body.codex ? {local_port:41001,lease:'first',port:8000}
      : {confirm_codex:binding,name:peer.name}});
  });
  await page.route('**/api/port-forward/close', route => {
    closed.push(route.request().postDataJSON().lease);
    return route.fulfill({json:{ok:true}});
  });
  await page.route('http://127.0.0.1:41001/**', route =>
    route.fulfill({contentType:'text/html', body:'Peer preview'}));
  await page.fill('#browser-url','http://127.0.0.1:8000/view?x=1#abc');
  await page.click('#browser-go');
  await page.waitForSelector('#dialog-desc:visible');
  assert.match(await page.innerText('#dialog-desc'), /Codex peer.*Node\.js.*127\.0\.0\.1:8000/);
  await page.click('#dialog-cancel');
  assert.deepEqual(forwarded.slice(),[{profile_id:'peer',port:8000}]);
  assert.equal(await page.getAttribute('#browser-frame','src'),null);
  await page.click('#browser-go');
  await page.click('#dialog-confirm');
  await waitFor(() => forwarded.length === 3);
  assert.equal(await page.isDisabled('#browser-go'),true);
  await page.press('#browser-url','Enter');
  release();
  await page.frameLocator('#browser-frame').getByText('Peer preview').waitFor();
  assert.equal(forwarded.length,3);
  assert.deepEqual(forwarded.at(-1).codex,{confirm:binding});
  assert.equal(await page.getAttribute('#browser-frame','src'),'http://127.0.0.1:41001/view?x=1#abc');
  assert.match(await page.innerText('#browser-target'), /Codex 通道/);
  await page.click('#browser-refresh');
  await waitFor(() => forwarded.length === 4);
  assert.deepEqual(forwarded.at(-1).codex,{lease:'first'});
  assert.deepEqual(closed,[]);
  await page.click('#browser-close');
  await waitFor(() => closed.length > 0);
  assert.deepEqual(closed,['first']);
  assert.equal(await page.getAttribute('#browser-frame','src'),'about:blank');
  assert.deepEqual(errors,[]);
});

test('local and SSH panes distinguish the same port across quick preview, automation and external links', options, async t => {
  const {page, api, errors} = await desktop(t);
  await api('config', {profiles:[{id:'dev',name:'开发机',ssh_target:'devbox'}],active_profile:'dev'});
  const local = 'http://127.0.0.1:5173/';
  const remote = 'http://127.0.0.1:41573/';
  const base = {workspace_id:'w', state:'idle', alive:true, preview_urls:[local]};
  const terminals = {
    win:{...base, id:'win', kind:'shell', title:'PowerShell', spec:{shell_profile:'powershell'}},
    ssh:{...base, id:'ssh', kind:'ssh', title:'SSH', spec:{profile_id:'dev'}},
  };
  const leaf = (id:string) => ({type:'leaf', id:'pane-'+id, active:0, tabs:[id]});
  const layout = {type:'split', id:'split', dir:'row', ratio:0.5, a:leaf('win'), b:leaf('ssh')};
  const snap = {active_workspace:'w', terminals, notifications:[], workspaces:[{id:'w',name:'Split',layout}]};
  await page.route('**/api/state', route => route.fulfill({json:snap}));
  await page.routeWebSocket('**/ws/state', ws => ws.send(JSON.stringify({type:'state',state:snap})));
  for (const term of Object.values(terminals)) {
    await page.routeWebSocket('**/ws/terminal/'+term.id, ws => {
      ws.send(JSON.stringify({type:'init',terminal:{...term,output_stream:term.id,buffer_start:0,buffer_length:0}}));
    });
  }
  const forwards: unknown[] = [];
  await page.route('**/api/port-forward', route => {
    forwards.push(route.request().postDataJSON());
    return route.fulfill({json:{local_port:41573}});
  });
  await page.route(local, route => route.fulfill({contentType:'text/html',body:'Windows site'}));
  await page.route(remote, route => route.fulfill({contentType:'text/html',body:'Remote site'}));
  await page.setViewportSize({width:1620,height:760});
  await page.reload();
  await page.waitForFunction('window.workspaceBrowser && window.profileById?.("dev")');
  await page.evaluate('window.opened=[];window.cmuxDesktop={api:{open_external:async url=>opened.push(url)}}');
  const host = page.locator('#wb-host');
  const frame = page.frameLocator('#browser-frame');
  await page.click('.tab[data-tid="win"]');
  assert.match(await page.innerText('#studio-ports'), /本机预览/);
  await page.click('#btn-browser');
  assert.equal(await host.inputValue(), '');
  await page.fill('#browser-url', local);
  await page.click('#browser-go');
  await frame.getByText('Windows site').waitFor();
  assert.deepEqual(await page.evaluate('opened'), []);
  await page.click('#browser-external');
  assert.deepEqual(await page.evaluate('opened'), [local]);
  assert.deepEqual(forwards, []);
  await page.click('.tab[data-tid="ssh"]');
  assert.equal(await host.inputValue(), 'dev');
  assert.match(await page.innerText('#studio-ports'), /远端预览/);
  await page.click('#browser-external');
  await page.waitForFunction('opened.length===2');
  assert.equal(await page.evaluate('opened.at(-1)'), remote);
  await page.click('#browser-refresh');
  await frame.getByText('Remote site').waitFor();
  assert.match(await page.innerText('#browser-target'), /开发机/);
  await page.click('#wb-live');
  assert.equal(await host.inputValue(), 'dev');
  await page.fill('#wb-address', local);
  await page.click('#wb-external');
  await page.waitForFunction('opened.length===3');
  assert.equal(await page.evaluate('opened.at(-1)'), remote);
  assert.deepEqual(forwards, Array(3).fill({profile_id:'dev',port:5173}));
  await host.selectOption('');
  await page.evaluate('renderTopbar()');
  assert.equal(await host.inputValue(), '');
  await page.click('#wb-quick');
  await page.click('#browser-external');
  assert.equal(await page.evaluate('opened.at(-1)'), local);
  await host.selectOption('dev');
  await page.click('.tab[data-tid="win"]');
  assert.equal(await host.inputValue(), '');
  await page.click('#wb-live');
  await page.fill('#wb-address','http://0.0.0.0:5173/');
  await page.click('#wb-external');
  assert.equal(await page.evaluate('opened.at(-1)'), local);
  assert.equal(forwards.length, 3);
  assert.deepEqual(errors, []);
});

test('remote terminal links preview the originating server and confirm labeled targets', options, async t => {
  const {page, errors} = await desktop(t);
  const term = {id:'links', workspace_id:'w', kind:'codex', title:'Remote', spec:{profile_id:'dev'},
    state:'working', alive:true};
  const snap = {active_workspace:'w', terminals:{links:term}, notifications:[], workspaces:[{
    id:'w', name:'Remote', layout:{type:'leaf', id:'leaf', active:0, tabs:['links']},
  }]};
  const link = 'http://localhost:5173/path?test=1#now';
  const output = Buffer.from(link + '\r\n\x1b]8;;' + link + '\x07Preview\x1b]8;;\x07\r\nhttps://example.org/');
  await page.route('**/api/state', route => route.fulfill({json:snap}));
  await page.routeWebSocket('**/ws/state', ws => ws.send(JSON.stringify({type:'state', state:snap})));
  await page.routeWebSocket('**/ws/terminal/links', ws => {
    ws.send(JSON.stringify({type:'init', terminal:{...term, output_stream:'one', buffer_start:0, buffer_length:output.length}}));
    ws.send(output);
  });
  await page.reload();
  await page.evaluate('window.previews=[]; window.externalPages=[]; workspaceBrowser.open=async o=>previews.push(o);' +
    'window.cmuxDesktop={api:{open_external:async u=>externalPages.push(u)}}');
  await clickTerminalLink(page, 'localhost');
  assert.deepEqual(await page.evaluate('previews'), [{profile_id:'dev', workspace_id:'w', url:link, task_id:undefined}]);
  await clickTerminalLink(page, 'Preview');
  await page.waitForSelector('#dialog-confirm:visible');
  assert.equal(await page.innerText('#dialog-desc'), link);
  await page.click('#dialog-cancel');
  assert.equal(await page.evaluate('previews.length'), 1);
  await clickTerminalLink(page, 'Preview');
  await page.click('#dialog-confirm');
  assert.equal(await page.evaluate('previews.length'), 2);
  await clickTerminalLink(page, 'example.org');
  assert.deepEqual(await page.evaluate('externalPages'), ['https://example.org/']);
  assert.deepEqual(errors, []);
});

test('sidebar and tabs distinguish an active program, user action and a finished turn', options, async t => {
  const {page, api, errors} = await desktop(t);
  const {terminal} = await api('workspaces', {kind:'shell'});
  await page.reload();
  await page.waitForSelector('.term-view');
  for (const [state, label, program] of [
    ['working','程序运行中',''],
    ['idle','就绪','kimi-code'],
    ['working','运行中','kimi-code'],
    ['blocked','等待你','claude-code'],
    ['done','已完成','claude-code'],
    ['error','本轮失败','gemini-cli'],
  ]) {
    const activity_source = program ? 'program' : 'process';
    await page.evaluate(data => (window as any).applyTerminalUpdate(data), {...terminal,state,program,activity_source});
    assert.equal(await page.innerText('#active-state'), label);
    const name = ({'kimi-code':'Kimi Code', 'claude-code':'Claude Code', 'gemini-cli':'Gemini CLI'} as Record<string,string>)[program];
    assert.equal(await page.innerText('.ws-item .sub'), [label, name].filter(Boolean).join(' · '));
    assert.equal(await page.getAttribute('.tab .state-dot','title'), [name,label].filter(Boolean).join(' · '));
    assert.equal(await page.locator('.connection-status, .pending-terminal').count(), 0);
  }
  assert.deepEqual(errors, []);
});

test('remote Codex can scroll past a replaced screen without typing into the CLI', options, async t => {
  const {page, errors} = await desktop(t);
  const term = {id:'codex', workspace_id:'w', title:'Codex', kind:'codex', alive:true,
    state:'idle', spec:{thread_id:'019c7714-3b77-74d1-9866-e1f484aae2ab'}, pty_backend:'conpty'};
  const snap = {active_workspace:'w', terminals:{codex:term}, notifications:[], workspaces:[{
    id:'w', name:'Codex', layout:{type:'leaf', id:'leaf', active:0, tabs:['codex']},
  }]};
  await page.route('**/api/state', route => route.fulfill({json:snap}));
  let stateSocket!: import('playwright-core').WebSocketRoute;
  await page.routeWebSocket('**/ws/state', ws => {
    stateSocket = ws;
    ws.send(JSON.stringify({type:'state',state:snap}));
  });
  const inputs: string[] = [];
  let socket!: import('playwright-core').WebSocketRoute;
  await page.routeWebSocket('**/ws/terminal/codex', ws => {
    socket = ws;
    ws.onMessage(raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === 'input') inputs.push(frame.data);
    });
    ws.send(JSON.stringify({type:'init',terminal:term}));
    ws.send(Buffer.from('first response\r\n'.repeat(80)+'\x1b[3J\x1b[2J\x1b[HLIVE'));
  });
  const pages: any[] = [];
  const target = 'https://example.org/changes/42#note';
  const reply = [
    '**两处冲突已解决**，可以复审。', '',
    '- [后端 MR !42](' + target + ')',
    '- 最新提交 `b189d5f`', '',
    '### 处理结果', '',
    '1. 修复冲突', '2. 保留校验', '',
    '| 检查项 | 结果 |', '| --- | --- |', '| 编译 | 通过 |', '',
    '```ts', 'const msg = "<b>**测试**</b>";', '```', '',
    '![图片](https://example.org/image.png) [无效](javascript:alert(1))', '',
    '<img src=x onerror="alert(1)">', '', '测试清单\n'.repeat(80),
  ].join('\n');
  await page.route('**/api/terminals/codex/codex-history', route => {
    const req = route.request().postDataJSON();
    pages.push(req);
    return route.fulfill({json: req.cursor ? {
      messages:[{role:'assistant',text:'早先回答 <img src=x>\n'.repeat(60)}],cursor:null,
    } : {
      messages:[{role:'user',text:'保留 **原文**'}, {role:'assistant',text:reply}],cursor:'older',
    }});
  });
  await page.reload();
  await page.locator('.xterm-rows').filter({hasText:'LIVE'}).waitFor();
  await page.waitForTimeout(150);
  assert.equal(await page.evaluate('views.get("codex").term.buffer.active.baseY'),0);
  await page.locator('.xterm-screen').hover();
  await page.mouse.wheel(0,-180);
  const history = page.locator('.codex-history-scroll');
  await history.filter({hasText:'测试清单'}).waitFor({timeout:3000});
  assert.ok(await history.evaluate(el => el.scrollTop > 0));
  const answer = history.locator('article.assistant');
  assert.equal(await answer.locator('p strong').first().textContent(), '两处冲突已解决');
  assert.equal(await answer.locator('h3').textContent(), '处理结果');
  assert.equal(await answer.locator('li code').textContent(), 'b189d5f');
  assert.equal(await answer.locator('ol li').count(), 2);
  assert.equal(await answer.locator('table tbody td').last().textContent(), '通过');
  assert.equal(await answer.locator('pre code').textContent(), 'const msg = "<b>**测试**</b>";');
  assert.match(await history.locator('article.user').innerText(), /保留 \*\*原文\*\*/);
  assert.equal(await history.locator('img,script,iframe,[onerror]').count(), 0);
  assert.equal(await history.getByRole('link').count(), 1);
  await history.getByRole('link',{name:'后端 MR !42'}).click();
  await page.waitForSelector('#dialog-confirm:visible');
  assert.equal(await page.innerText('#dialog-desc'), target);
  await page.click('#dialog-cancel');
  await history.hover();
  await history.evaluate(el => { el.scrollTop = 0; });
  await page.mouse.wheel(0,-180);
  await history.filter({hasText:'早先回答'}).waitFor();
  assert.equal(await history.locator('img').count(),0);
  assert.ok(await history.evaluate(el => el.scrollTop > 0));
  assert.equal(pages.length,2);
  assert.equal(pages[0].thread_id,term.spec.thread_id);
  assert.equal(pages[1].cursor,'older');
  socket.send(Buffer.from('\r\nLIVE-UPDATE'));
  await page.keyboard.press('Escape');
  await history.waitFor({state:'hidden'});
  await page.locator('.xterm-rows').filter({hasText:'LIVE-UPDATE'}).waitFor();
  assert.deepEqual(inputs,[]);
  await page.locator('.codex-history-open').click();
  await history.filter({hasText:'测试清单'}).waitFor();
  stateSocket.send(JSON.stringify({type:'terminal', terminal:{...term,spec:{thread_id:'019c7714-3b77-74d1-9866-e1f484aae2ac'}}}));
  await history.waitFor({state:'hidden'});
  assert.deepEqual(errors,[]);
});

test('remote Codex resume keeps a single scrollable Chinese table after preview and tab changes', options, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'cmux-codex-history-'));
  t.after(() => rm(folder, {force:true,recursive:true}));
  const agent = join(folder, 'agent.cjs');
  const table = Array.from({length:72}, (_, i) => 'T' + (100+i) + '  中文表格  测试通过');
  await writeFile(agent, [
    'if (!process.argv.includes("--no-alt-screen")) process.stdout.write("\\x1b[?1049h\\x1b[?1003h");',
    'console.log("› TABLE-PROMPT");',
    'console.log(' + JSON.stringify(table.join('\n')) + ');',
    'console.log(process.argv.includes("resume") ? "RESUMED" : "ORIGINAL");',
    'process.stdin.resume();',
  ].join('\n'));
  const {page, api, errors} = await desktop(t, agent);
  await page.evaluate(() => localStorage.setItem('cmux-win:renderer','xterm'));
  const {terminal, workspace} = await api('workspaces',{kind:'codex'});
  await page.reload();
  const rows = page.locator('.xterm-rows');
  await rows.filter({hasText:'ORIGINAL'}).waitFor();
  await page.evaluate('toggleBrowser(true)');
  const term = 'views.get(' + JSON.stringify(terminal.id) + ').term';
  const checkTable = async () => {
    const lines = await page.evaluate<string[]>(
      '((b) => Array.from({length:b.length},(_,i)=>b.getLine(i).translateToString(true)))('+term+'.buffer.active)');
    assert.equal(lines.filter(l => l.includes('TABLE-PROMPT')).length,1);
    assert.deepEqual(lines.filter(l => /^T\d/.test(l)),table);
    return lines;
  };
  await page.waitForFunction(term + '.cols < 70');
  await api('workspaces/'+workspace.id+'/terminals', {kind:'shell', pane_id:workspace.layout.id});
  await page.waitForSelector('.tab:nth-child(2).active');
  await page.evaluate('toggleBrowser(false)');
  await page.setViewportSize({width:1500,height:915});
  await page.locator('.tab').first().click();
  await page.waitForFunction(term + '.cols > 100');
  await checkTable();
  await api('terminals/'+terminal.id+'/restart', {});
  await rows.filter({hasText:'RESUMED'}).waitFor();
  assert.equal((await checkTable()).includes('ORIGINAL'),false);
  await page.locator('.xterm-screen').hover();
  await page.mouse.wheel(0,-600);
  await page.waitForFunction('((b) => b.viewportY < b.baseY)('+term+'.buffer.active)');
  assert.deepEqual(errors,[]);
});

test('Codex app metadata and prior status messages stay out of exit and retry controls', options, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'cmux-status-'));
  t.after(() => rm(folder, {force:true,recursive:true}));
  const agent = join(folder, 'agent.cjs');
  await writeFile(agent, [
    'process.stdout.write("\\x1b]7501;state=working:app=codex\\x07ready\\n");',
    'process.stdin.once("data",()=>{',
    '  process.stdout.write("\\x1b]7501;state=done:app=codex Check complete\\x07",()=>process.exit(0));',
    '});',
  ].join('\n'));
  const {page, api, errors} = await desktop(t, agent);
  const {terminal} = await api('workspaces',{kind:'codex'});
  const read = async () => (await api('state')).terminals[terminal.id];
  await waitFor(async () => (await api('terminals/' + terminal.id + '/output?strip=1')).text.includes('ready'));
  assert.equal((await read()).state_detail, '');
  await page.reload();
  await page.waitForSelector('.term-view');
  assert.equal(await page.locator('.connection-status').count(), 0);
  await api('terminals/' + terminal.id + '/input', {data:'exit\r'});
  await page.getByRole('button', {name:'重新连接'}).waitFor();
  const exited = await read();
  assert.equal(exited.state, 'exited');
  assert.equal(exited.state_detail, '');
  assert.equal(await page.innerText('.connection-status span'), 'Codex 已退出');
  // A previous service can still send stale metadata to an upgraded UI.
  await page.evaluate(t => (window as any).applyTerminalUpdate({...t,state_detail:':app=codex',exitstatus:7}), exited);
  assert.equal(await page.innerText('.connection-status span'), 'Codex 已退出（退出码 7）');
  await page.getByRole('button', {name:'重新连接'}).click();
  await page.waitForSelector('.connection-status', {state:'detached'});
  assert.equal((await read()).alive, true);
  assert.deepEqual(errors, []);
});

test('reconnecting streams keep terminal history, grid, selection and the native layer stable', options, async t => {
  const { page, errors } = await desktop(t);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const term = { id: 'replay', workspace_id: 'w', title: 'Remote', kind: 'ssh', spec: {},
    alive: false, state: 'reconnecting', state_detail: '2/5' };
  const history = Buffer.from('项目\r\nkeep me\x1b[6n\r\n' + 'line\r\n'.repeat(40) + 'tail');
  const suffix = ' + resumed\r\n';
  const snap = { active_workspace: 'w', terminals: { replay: term }, notifications: [], workspaces: [{
    id: 'w', name: 'Remote', layout: {type: 'leaf', id: 'leaf', active: 0, tabs: ['replay']},
  }]};
  const inputs: string[] = [];
  const sockets: import('playwright-core').WebSocketRoute[] = [];
  let events!: import('playwright-core').WebSocketRoute;
  await page.route('**/api/state', route => route.fulfill({json: snap}));
  await page.routeWebSocket('**/ws/state', ws => {
    events = ws;
    ws.send(JSON.stringify({type: 'state', state: snap}));
  });
  await page.routeWebSocket('**/ws/terminal/replay', ws => {
    sockets.push(ws);
    ws.onMessage(data => {
      const frame = JSON.parse(data.toString());
      if (frame.type === 'input') inputs.push(frame.data);
    });
    if (sockets.length >= 3) return; // Hold init while the user reads offline.
    const resumed = sockets.length > 1;
    const buf = resumed ? Buffer.concat([history.subarray(3), Buffer.from(suffix)]) : history;
    ws.send(JSON.stringify({type: 'init', terminal: {...term, output_stream: 'same', buffer_start: resumed ? 3 : 0,
      buffer_length: buf.length, alive: resumed, state: resumed ? 'idle' : 'reconnecting'}}));
    if (resumed) ws.send(buf.subarray(0, 8));
    ws.send(resumed ? buf.subarray(8) : buf);
  });
  await page.addInitScript(`if (window === window.top) localStorage.setItem('cmux-win:renderer','windows');
    window.framesSent = [];
    window.cmuxDesktop = {api:{render:async r => {
      framesSent.push(r);
      if (r.kind === 'layout') return {cols:78,rows:24,selectionOverlay:true,nativeViewport:true};
      if (r.kind === 'selection') return true;
    }}};`);
  await page.reload();
  const host = page.locator('.term-host');
  await page.waitForFunction('framesSent.some(r => r.kind==="output" && r.data.includes("keep me"))');
  await page.waitForFunction('views.get("replay").term.buffer.active.baseY > 1');
  const height = await host.evaluate(el => el.clientHeight);
  await host.click();
  await page.evaluate('views.get("replay").term.scrollToLine(1); views.get("replay").term.select(0,1,4)');
  await page.waitForFunction('framesSent.some(r => r.kind==="viewport" && r.caret === null && r.offset===18)');
  await page.waitForFunction('framesSent.some(r => r.kind==="selection" && JSON.stringify(r.rects)==="[[0,0,4,1]]")');
  await page.keyboard.type('inactive');
  assert.equal(inputs.length, 0);
  await sockets[0].close();
  await page.waitForFunction('views.get("replay").term.buffer.active.getLine(42)?.translateToString(true) === "tail + resumed"');
  assert.equal(await page.evaluate('views.get("replay").term.buffer.active.viewportY'), 1);
  assert.equal(await page.evaluate('views.get("replay").term.getSelection()'), 'keep');
  assert.equal(await host.evaluate(el => el.clientHeight), height);
  await page.evaluate('views.get("replay").term.clearSelection()');
  await page.waitForFunction('framesSent.some(r => r.kind==="output" && r.data.includes("resumed"))');
  assert.equal(await page.evaluate('framesSent.filter(r=>r.kind==="output").map(r=>r.data).join("")'), history.toString() + suffix);
  assert.equal(await page.evaluate('framesSent.some(r => r.kind==="close")'), false);
  assert.equal(await page.evaluate('framesSent.some(r => r.kind==="hide")'), false);
  await page.evaluate('views.get("replay").term.scrollToBottom()');
  const caret = 'framesSent.findLast(r=>r.kind==="viewport")?.caret';
  await page.waitForFunction('JSON.stringify(' + caret + ') === "[0,23]"');
  await page.evaluate('views.get("replay").term.blur()');
  await page.waitForFunction(caret + ' === null');
  await page.evaluate('views.get("replay").term.focus()');
  await page.waitForFunction('JSON.stringify(' + caret + ') === "[0,23]"');
  sockets[1].send(Buffer.from('\x1b[?25l'));
  await page.waitForFunction(caret + ' === null');
  sockets[1].send(Buffer.from('\x1b[?25h\x1b[1;3H'));
  await page.waitForFunction('JSON.stringify(' + caret + ') === "[2,0]"');
  await host.hover();
  await page.mouse.wheel(0, -140);
  await page.waitForFunction('framesSent.findLast(r=>r.kind==="viewport")?.offset > 0');
  assert.equal(await page.evaluate(caret), null);
  await page.waitForFunction('framesSent.findLast(r=>r.kind==="viewport")?.offset === views.get("replay").term.buffer.active.baseY - views.get("replay").term.buffer.active.viewportY');
  await page.evaluate('views.get("replay").term.scrollToBottom()');
  await page.waitForFunction('JSON.stringify(' + caret + ') === "[2,0]"');
  assert.equal(await page.evaluate('framesSent.some(r => r.kind==="hide")'), false);
  await host.click();
  await page.keyboard.type('a');
  await waitFor(() => inputs.includes('a'));
  assert.deepEqual(inputs, ['a']);
  await sockets[1].close();
  await page.waitForFunction('views.get("replay").term.textarea.readOnly');
  await page.waitForFunction(caret + ' === null');
  await page.evaluate('views.get("replay").term.scrollToLine(1); views.get("replay").term.select(0,1,4)');
  await page.keyboard.type('offline');
  await page.keyboard.press('Shift+Enter');
  assert.equal(await page.evaluate('views.get("replay").term.buffer.active.viewportY'), 1);
  await page.evaluate(() => navigator.clipboard.writeText('before copy'));
  await page.keyboard.press('Control+c');
  await page.waitForFunction(async () => await navigator.clipboard.readText() === 'keep');
  events.send(JSON.stringify({type:'terminal', terminal:{...term, state:'failed', state_detail:'自动重连失败'}}));
  await page.getByRole('button', {name:'重新连接'}).waitFor();
  assert.equal(await page.innerText('#active-state'), '连接失败');
  assert.equal(await host.evaluate(el => el.clientHeight), height);
  assert.ok(await page.locator('.term-view').isVisible());
  // If the buffer rolled past us, or a new server restored the same tab ID,
  // the old screen must be replaced even for matching offsets and lengths.
  for (const [index, stream, line] of [[2, 'same', 'after gap'], [3, 'new', 'new epoch']] as const) {
    if (index === 3) await sockets[2].close();
    await waitFor(() => sockets.length === index + 1);
    sockets[index].send(JSON.stringify({type:'init', terminal:{...term, output_stream:stream,
      buffer_start:4096, buffer_length:Buffer.byteLength(line), alive:true, state:'idle'}}));
    sockets[index].send(Buffer.from(line));
    await page.waitForFunction('views.get("replay").term.buffer.active.getLine(0)?.translateToString(true) === ' + JSON.stringify(line));
  }
  assert.deepEqual(inputs, ['a']);
  assert.deepEqual(errors, []);
});

test('first task distinguishes local work from a remote session and prevents invalid manual combinations', options, async t => {
  const {page, errors} = await desktop(t);
  const agents = [{name:'codex',label:'Codex',available:true}, {name:'manual',label:'本机终端',available:true}];
  await page.route('**/api/tasks', route => route.fulfill({json:{tasks:[], agents, git:true, gh:false}}));
  await page.evaluate('workspaceTasks.open({create:true})');
  const panel = page.locator('#workspace-tasks');
  assert.match(await panel.innerText(), /远程 Codex/);
  assert.equal(await panel.locator('#task-filter').count(), 0);
  await page.setViewportSize({ width: 820, height: 540 });
  assert.ok(await panel.locator('#task-create [type=submit]').evaluate(el =>
    el.getBoundingClientRect().bottom <= el.closest('#task-main')!.getBoundingClientRect().bottom));
  await page.click('[data-do=example]');
  assert.match(await page.inputValue('#task-prompt'), /README/);
  await page.selectOption('#task-mode','batch');
  await page.click('#task-create summary');
  await page.fill('#task-service','npm run dev');
  await page.check('#task-auto');
  await page.selectOption('.task-job select','manual');
  assert.equal(await page.inputValue('#task-mode'), 'interactive');
  assert.ok(await page.isDisabled('#task-mode'));
  assert.ok(await page.isDisabled('#task-auto'));
  assert.ok(!await page.isChecked('#task-auto'));
  assert.equal(await page.inputValue('#task-service'), 'npm run dev');
  await page.selectOption('.task-job select','codex');
  assert.ok(!await page.isDisabled('#task-mode'));
  assert.ok(!await page.isChecked('#task-auto'));
  assert.deepEqual(errors, []);
});

test('task form hides missing CLIs and asks before launching Kimi in batch mode',options,async t=>{
  const {page,errors}=await desktop(t);
  const agents = [
    {name:'claude',label:'Claude Code',available:false},
    {name:'kimi',label:'Kimi Code',available:true},
    {name:'manual',label:'本机终端',available:true},
  ];
  const posts:unknown[]=[];
  await page.route('**/api/tasks',route=>{
    if(route.request().method()==='POST'){
      posts.push(route.request().postDataJSON());
      return route.fulfill({status:400,json:{error:'fixture stop'}});
    }
    return route.fulfill({json:{tasks:[],agents,git:true,gh:false}});
  });
  await page.evaluate('workspaceTasks.open({create:true,repo:"D:/project",prompt:"check"})');
  const submit=page.locator('#task-create [type=submit]');
  await submit.waitFor();
  assert.deepEqual(await page.locator('.task-job option').allTextContents(),['Kimi Code','本机终端']);
  assert.equal(await page.inputValue('#task-mode'),'batch');
  assert.ok(await page.isDisabled('#task-mode'));
  await submit.click();
  await page.click('#dialog-cancel');
  assert.deepEqual(posts,[]);
  await submit.click();
  await page.click('#dialog-confirm');
  await waitFor(async()=>posts.length===1);
  assert.equal((posts[0] as {allowKimiAuto:boolean}).allowKimiAuto,true);
  assert.deepEqual(errors,[]);
});

test('task filter and visible actions track the same task, including status changes during polling', options, async t => {
  const {page, errors} = await desktop(t);
  const tasks = ['running','waiting'].map((state, index) => ({
    id:'t'+index,state,agent:'codex',mode:'interactive',alive:true,port:5000+index,
    base:'abcdef1234',repo:'D:/example',title:'Project '+index,prompt:'Requirement '+index,detail:'',path:'D:/project'+index,branch:'feature'+index,
  }));
  await page.route('**/api/tasks', route => route.fulfill({json:{tasks,agents:[],git:true,gh:false}}));
  await page.evaluate('workspaceTasks.open()');
  assert.equal(await page.innerText('#task-main h2'), 'Project 0');
  await page.selectOption('#task-filter','waiting');
  assert.equal(await page.innerText('#task-main h2'), 'Project 1');
  assert.equal(await page.getAttribute('#task-list [aria-pressed=true]', 'data-id'), 't1');
  await page.fill('#task-feedback','preserve this draft');
  tasks[1].state='review';
  await page.waitForSelector('#task-list [data-id=t1]', {state:'detached'});
  assert.ok(!await page.isVisible('[data-do=stop]'));
  await page.click('[data-do=reveal]');
  assert.equal(await page.innerText('#task-main h2'), 'Project 1');
  assert.equal(await page.inputValue('#task-feedback'),'preserve this draft');
  await page.selectOption('#task-filter','failed');
  assert.equal(await page.locator('#task-main [data-do=stop]').count(), 0);
  assert.equal(await page.locator('#task-create').count(), 0);
  assert.deepEqual(errors, []);
});

test('custom commands preserve lines, remember the last launch and confirm reruns', options, async t => {
  const {page, api, errors} = await desktop(t);
  const input = page.locator('#custom-command');
  const command = 'echo first_line\necho kimi resume\nexit';
  await page.click('#btn-custom');
  await input.waitFor();
  assert.equal(await input.evaluate(e => e.tagName), 'TEXTAREA');
  await input.fill('echo first_line');
  await input.press('Enter');
  assert.equal(await input.inputValue(), 'echo first_line\n');
  assert.equal((await api('state')).workspaces.length, 0);
  await input.fill(command);
  await input.press('Control+Enter');
  await page.getByRole('button', {name:'重新运行', exact:true}).waitFor();
  const state = await api('state');
  const tid = state.workspaces[0].layout.tabs[0];
  assert.equal(state.workspaces[0].name, 'echo first_line');
  assert.equal(state.terminals[tid].spec.command, command);
  assert.match((await api('terminals/' + tid + '/output?strip=1')).text, /kimi resume/);
  await page.getByRole('button', {name:'重新运行', exact:true}).click();
  assert.equal(await page.innerText('#dialog-desc'), command);
  await page.click('#dialog-cancel');
  assert.equal((await api('state')).terminals[tid].alive, false);
  await page.getByRole('button', {name:'重新运行', exact:true}).click();
  await page.click('#dialog-confirm');
  await waitFor(async () => (await api('terminals/' + tid + '/output?strip=1')).text.split('kimi resume').length >= 3);
  assert.equal((await api('state')).workspaces.length, 1);
  await api('workspaces/' + state.workspaces[0].id, undefined, 'DELETE');
  await page.reload();
  await page.click('#btn-custom');
  await page.waitForFunction(cmd => (document.querySelector('#custom-command') as HTMLTextAreaElement).value === cmd, command);
  assert.equal((await api('state')).workspaces.length, 0);
  await page.click('#custom-forget');
  await page.waitForFunction(() => !(document.querySelector('#custom-command') as HTMLTextAreaElement).value);
  await page.keyboard.press('Escape');
  await page.click('#btn-custom');
  await input.fill('echo draft');
  await page.route('**/api/workspaces', r => r.fulfill({status:400, json:{error:'fixture failure'}}));
  await page.click('#custom-submit');
  await page.waitForSelector('#custom-message:visible');
  assert.equal(await input.inputValue(), 'echo draft');
  assert.deepEqual(errors, []);
});

test('a named custom command without a template remembers its own empty workspace', options, async t => {
  const {page, api, errors} = await desktop(t);
  const command = 'echo purchase_order\necho resume';
  const input = page.locator('#custom-command');
  const name = page.locator('#custom-name');
  const reopen = page.locator('#empty-add-custom');
  const close = async () => {
    await page.click('.tab.active .tab-close');
    await reopen.waitFor();
  };
  await page.click('#btn-custom');
  await name.fill('采购');
  await page.uncheck('#custom-as-template');
  await name.fill('采购订单');
  assert.equal(await page.isChecked('#custom-as-template'), false);
  assert.equal(await page.isVisible('#custom-save'), false);
  await input.fill(command);
  await page.click('#custom-submit');
  await page.waitForSelector('.tab.active');
  assert.equal(await page.innerText('.tab-title'), '采购订单');
  const id = (await api('state')).workspaces[0].id;
  await close();
  await page.reload();
  await reopen.waitFor();
  assert.equal(await page.innerText('.ws-item.active .title'), '采购订单');
  assert.equal(await page.innerText('.ws-item.active .sub'), '待运行');
  assert.ok(await page.isVisible('.ws-item.active .kind-icon.custom'));
  assert.equal(await reopen.innerText(), '查看并运行');
  await reopen.click();
  await page.waitForSelector('#custom-submit:enabled');
  assert.equal(await name.isVisible(), false);
  assert.equal(await input.inputValue(), command);
  assert.deepEqual((await api('state')).terminals, {});
  const edited = command + '\necho edited';
  await input.fill(edited);
  await input.press('Control+Enter');
  await page.waitForSelector('.tab.active');
  const state = await api('state');
  assert.deepEqual(state.workspaces.map((w:any) => w.id), [id]);
  assert.equal(state.terminals[state.workspaces[0].layout.tabs[0]].spec.command, edited);
  await close();
  await reopen.click();
  await page.waitForSelector('#custom-forget:visible');
  assert.equal(await input.inputValue(), edited);
  await page.click('#custom-forget');
  await page.waitForSelector('#custom-forget', {state:'hidden'});
  await page.keyboard.press('Escape');
  await page.waitForSelector('.ws-item.active .kind-icon.workspace');
  assert.equal(await page.innerText('.ws-item.active .sub'), '未打开终端');
  // Legacy empty workspaces must not be silently associated with an unrelated launch.
  await reopen.click();
  await page.waitForSelector('#custom-recent');
  assert.equal(await input.inputValue(), '');
  await page.click('#custom-recent');
  assert.equal(await input.inputValue(), edited);
  assert.deepEqual((await api('state')).terminals, {});
  await page.click('#custom-submit');
  await page.waitForSelector('.tab.active');
  await close();
  await page.evaluate(() => localStorage.setItem('cmux-win:language', 'en'));
  await page.reload();
  await reopen.waitFor();
  assert.equal(await reopen.innerText(), 'Review and run');
  await reopen.click();
  await page.waitForSelector('#custom-submit:enabled');
  assert.equal(await input.inputValue(), edited);
  assert.equal((await api('state')).workspaces[0].id, id);
  assert.deepEqual(errors, []);
});

test('custom commands create reusable templates, support save only, and keep edits separate from live terminals', options, async t => {
  const {page, api, data, errors} = await desktop(t);
  const row = page.locator('.tpl-row').filter({hasText:'采购订单'}).first();
  const name = page.locator('#custom-name');
  const command = page.locator('#custom-command');
  const edit = async () => {
    await row.locator('.tpl-more').click();
    await page.click('#template-edit');
    await page.waitForSelector('#custom-submit:enabled');
  };
  assert.equal(await page.locator('#template-add').count(), 0);
  assert.equal(await page.innerText('#btn-custom'), '运行命令');
  await page.click('#btn-custom');
  assert.equal(await page.innerText('#custom-title'), '运行命令');
  assert.equal(await page.isChecked('#custom-as-template'), false);
  await name.fill('采购订单');
  assert.equal(await page.isChecked('#custom-as-template'), true);
  await name.clear();
  assert.equal(await page.isChecked('#custom-as-template'), false);
  await name.fill('采购订单');
  assert.equal(await page.isChecked('#custom-as-template'), true);
  await page.fill('#custom-cwd', data);
  await command.fill('echo purchase_order\necho resume');
  await page.click('#custom-save');
  await row.waitFor();
  assert.equal((await api('state')).workspaces.length, 0);
  await row.locator('.tpl-item').click();
  await page.waitForSelector('.tab.active');
  const [ws] = (await api('state')).workspaces;
  const tid = ws.layout.tabs[0];
  assert.equal((await api('state')).terminals[tid].spec.local_cwd, data);
  await edit();
  assert.equal(await command.inputValue(), 'echo purchase_order\necho resume');
  await command.fill('echo changed');
  await page.click('#custom-submit');
  await page.waitForSelector('#modal-custom.hidden', {state:'attached'});
  await row.locator('.tpl-item').click();
  assert.deepEqual(Object.keys((await api('state')).terminals), [tid]);
  await page.click('.tab.active .tab-close');
  await page.reload();
  await page.waitForSelector('#empty-add-custom.primary');
  await page.click('#empty-add-custom');
  await page.waitForSelector('#custom-submit:enabled');
  assert.equal(await command.inputValue(), 'echo changed');
  await page.click('#custom-submit');
  await page.waitForSelector('.tab.active');
  assert.deepEqual((await api('state')).workspaces.map((w:any) => w.id), [ws.id]);
  await row.locator('.tpl-more').click();
  await page.click('#template-instance');
  await page.waitForSelector('.ws-item:nth-child(2)');
  assert.equal((await api('state')).workspaces.length, 2);
  await row.locator('.tpl-more').click();
  await page.click('#template-copy');
  await page.click('#dialog-confirm');
  await page.getByText('采购订单 副本', {exact:true}).waitFor();
  await row.locator('.tpl-more').click();
  await page.click('#template-delete');
  await page.click('#dialog-confirm');
  await page.waitForFunction(() => document.querySelectorAll('.tpl-row').length === 1);
  assert.equal((await api('state')).workspaces.length, 2);
  await page.click('#btn-custom');
  assert.equal(await page.isChecked('#custom-as-template'), false);
  await name.fill('测试环境');
  assert.ok(await page.isChecked('#custom-as-template'));
  await command.fill('echo development');
  await command.press('Control+Enter');
  await page.waitForSelector('.ws-item:nth-child(3)');
  assert.equal(await page.innerText('.ws-item.active .title'), '测试环境');
  const third = (await api('state')).workspaces[2];
  await api('workspaces/' + third.id, undefined, 'DELETE');
  await page.locator('.tpl-item').filter({hasText:'测试环境'}).click();
  await waitFor(async () => (await api('state')).workspaces.some((w:any) => w.name === '测试环境' && w.id !== third.id));
  assert.deepEqual(errors, []);
});

test('the sidebar captures, renames and reopens a split layout without duplicating the workspace', options, async t => {
  const {page, api, errors} = await desktop(t);
  await page.click('#btn-shell');
  await page.waitForSelector('.tab.active');
  await page.click('#btn-split-row');
  await page.waitForFunction(() => document.querySelectorAll('.tab.active').length === 2);
  const [ws] = (await api('state')).workspaces;
  await api('workspaces/' + ws.id + '/terminals', {
    kind:'custom', command:'echo local_helper', pane_id:ws.layout.b.id, remember_command:true,
  });
  await page.waitForFunction(() => document.querySelectorAll('.tab').length === 3);
  await page.click('#template-capture');
  await page.fill('#dialog-fields [data-field=name]', '双栏开发');
  await page.click('#dialog-confirm');
  await page.locator('.tpl-name', {hasText:'双栏开发'}).waitFor();
  await page.click('.tpl-more');
  await page.click('#template-edit');
  await page.fill('#dialog-fields [data-field=name]', '测试双栏');
  await page.click('#dialog-confirm');
  await page.locator('.tpl-name', {hasText:'测试双栏'}).waitFor();
  for (const pane of [ws.layout.a, ws.layout.b]) {
    await api('workspaces/' + ws.id + '/panes/' + pane.id, undefined, 'DELETE');
  }
  await page.waitForSelector('#empty-restore-template');
  assert.equal(await page.innerText('#empty-add-custom'), '查看并运行');
  const launch = page.waitForRequest('**/api/workspaces/from-template');
  await page.click('#empty-restore-template');
  await page.waitForFunction(() => document.querySelectorAll('.tab.active').length === 2);
  assert.equal(await page.locator('.tab').count(), 3);
  const {grids} = (await launch).postDataJSON();
  assert.equal(grids.length, 3);
  assert.deepEqual(grids[1], grids[2]);
  assert.ok(grids[0].cols > 10 && grids[0].cols < 100);
  assert.deepEqual(grids[0], await page.evaluate('views.get(document.querySelector(".tab.active").dataset.tid).fitAddon.proposeDimensions()'));
  assert.deepEqual((await api('state')).workspaces.map((w:any) => w.id), [ws.id]);
  assert.deepEqual(errors, []);
});

test('save and restart ignores repeat clicks and only reloads a different ready service', options, async t => {
  const {page, errors} = await desktop(t);
  let config = 0, restart = 0, ready = 0, loads = 0;
  await page.route('**/api/config', r => {
    if (r.request().method() === 'POST') config++;
    return r.continue();
  });
  await page.route('**/api/restart', r => {
    restart++;
    return r.fulfill({json:{ok:true,instance:'original'}});
  });
  await page.route('**/api/ready', r => {
    ready++;
    if (ready === 2) return r.abort('connectionrefused');
    return r.fulfill({json:{app:'cmux-win',instance: ready < 4 ? 'original' : 'next'}});
  });
  page.on('framenavigated', f => { if (f === page.mainFrame()) loads++; });
  await page.click('#btn-config');
  const btn = page.locator('#config-save-restart');
  // evaluate() can click the hidden button before the settings request has populated the form.
  await btn.waitFor({state:'visible'});
  await btn.evaluate((button: HTMLButtonElement) => {button.click(); button.click()});
  await waitFor(() => restart > 0);
  assert.equal(await btn.isDisabled(), true);
  assert.equal(await page.isDisabled('#config-save'), true);
  await waitFor(() => ready >= 2);
  assert.equal(loads, 0);
  await waitFor(() => loads > 0);
  await page.waitForSelector('#btn-config');
  assert.ok(ready >= 4);
  assert.deepEqual([config,restart,loads],[1,1,1]);
  assert.deepEqual(errors, []);
});

test('restored local tabs show their own directories and wait for an explicit start', options, async t => {
  const {page, api, data, stop, launch, errors, url} = await desktop(t);
  const project = join(data, 'gzg & 财务');
  await mkdir(project);
  const shell = {kind:'shell', local_cwd:project, shell_profile:'powershell'};
  const {workspace,terminal:first} = await api('workspaces', shell);
  const add = 'workspaces/'+workspace.id+'/terminals';
  const {terminal:second} = await api(add, {...shell,local_cwd:data});
  const {terminal:last} = await api(add, {...shell,kind:'custom',command:'echo preview'});
  await api('terminals/'+second.id+'/rename',{name:'采购订单'});
  await api('terminals/'+second.id+'/agent-state',{generation:1,app:'kimi-code',state:'idle',cwd:data});
  await page.goto('about:blank');
  await stop();
  await launch();
  await page.goto(url);
  const panel = page.locator('.pending-terminal');
  const path = panel.locator('.recovery-directory code');
  const tab = (id:string) => page.locator('.tab[data-tid="'+id+'"]');
  await tab(last.id).waitFor();
  assert.equal(await path.innerText(), project);
  await panel.getByRole('button',{name:'查看并运行'}).click();
  assert.match(await page.innerText('#dialog-desc'), /echo preview/);
  await page.keyboard.press('Escape');
  await tab(second.id).click();
  await page.waitForSelector('.tab.active[data-tid="'+second.id+'"]');
  assert.equal(await path.innerText(), data);
  assert.match(await panel.innerText(), /采购订单.*Kimi Code/);
  await panel.getByRole('button',{name:'选择会话'}).click();
  assert.match(await page.innerText('#dialog-desc'), /kimi --session/);
  await page.keyboard.press('Escape');
  assert.equal((await api('resources')).alive, 0);
  await tab(first.id).click();
  await page.waitForSelector('.tab.active[data-tid="'+first.id+'"]');
  assert.equal(await path.innerText(), project);
  assert.ok((await tab(first.id).locator('.tab-title').getAttribute('title'))?.includes(project));
  await panel.getByRole('button',{name:'恢复终端'}).click();
  await page.waitForSelector('.term-view:visible');
  assert.equal((await api('resources')).alive, 1);
  assert.equal((await api('state')).terminals[first.id].alive, true);
  assert.deepEqual(errors, []);
});

test('a restored custom tab exposes its saved text without launching the command', options, async t => {
  const {page, api} = await desktop(t);
  const term = { id: 'previous', workspace_id:'w', kind:'custom', state:'paused', title:'Kimi',
    alive:false, has_restored_output:true, spec:{command:'kimi resume'} };
  const snapshot = {active_workspace:'w',terminals:{previous:term},notifications:[], workspaces:[
    {id:'w',name:'Kimi',layout:{type:'leaf',id:'p',active:0,tabs:['previous']}}]};
  await page.route('**/api/terminals/previous/restored-output', r => r.fulfill({json:{text:'first\n<last output>'}}));
  await page.evaluate(s => (window as any).applySnapshot(s), snapshot);
  await page.getByRole('button', {name:'上次输出'}).click();
  await page.waitForSelector('#modal-dialog.transcript #dialog-desc:visible');
  assert.equal(await page.innerText('#dialog-desc'), 'first\n<last output>');
  await page.click('#dialog-confirm');
  assert.equal(await page.textContent('#dialog-desc'), '');
  assert.equal((await api('resources')).alive, 0);
  await page.evaluate(t => (window as any).applyTerminalUpdate({...t, has_restored_output:false}), term);
  assert.equal(await page.locator('.restored-output').count(), 0);
});

test('restart timeout lets the user recheck without sending another restart', options, async t => {
  const {page} = await desktop(t);
  let restarts = 0, probes = 0, ready = false;
  await page.route('**/api/restart', r => {
    restarts++;
    return r.fulfill({json:{ok:true, instance:'old'}});
  });
  await page.route('**/api/ready', async r => {
    probes++;
    if (ready) return r.fulfill({json:{app:'cmux-win',instance:'recovered'}});
    // Expire the first wait after one failed probe.
    await page.evaluate(() => {
      const now = Date.now;
      Date.now = () => now() + 31000;
    });
    return r.abort('connectionrefused');
  });
  await page.click('#btn-config');
  await page.click('#config-save-restart');
  await page.waitForSelector('#config-recheck:visible');
  assert.match(await page.innerText('#config-msg'), /尚未就绪/);
  ready = true;
  await Promise.all([page.waitForEvent('domcontentloaded'), page.click('#config-recheck')]);
  assert.equal(restarts, 1);
  assert.equal(probes, 2);
  await page.waitForSelector('#btn-config');
});

test('Chromium IME stays inside the terminal at the last column and commits once', options, async t => {
  const {page, errors} = await desktop(t);
  const term = {id:'ime', workspace_id:'w', title:'IME', kind:'shell', alive:true, state:'idle', spec:{}};
  const snap = {active_workspace:'w', terminals:{ime:term}, notifications:[], workspaces:[{
    id:'w', name:'IME', layout:{type:'leaf', id:'p', active:0, tabs:['ime']},
  }]};
  const inputs: string[] = [], sizes: string[] = [];
  let socket!: import('playwright-core').WebSocketRoute;
  await page.route('**/api/state', route => route.fulfill({json:snap}));
  await page.routeWebSocket('**/ws/state', ws => ws.send(JSON.stringify({type:'state', state:snap})));
  await page.routeWebSocket('**/ws/terminal/ime', ws => {
    socket = ws;
    ws.onMessage(raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === 'input') inputs.push(frame.data);
      if (frame.type === 'resize') sizes.push(frame.cols + 'x' + frame.rows);
    });
    ws.send(JSON.stringify({type:'init', terminal:term}));
    // A TUI can hide the real cursor and draw a block somewhere else.
    ws.send(Buffer.from((term.kind === 'shell' ? '' : '\x1b[?1049h\x1b[?25l█') + '\x1b[3;5H'));
  });
  await page.addInitScript(() => {
    const layers: string[] = [];
    Object.assign(window, {layers, cmuxDesktop:{api:{render:async (r:{kind:string; rect?:number[] | null}) => {
      if (r.kind === 'layout' || r.kind === 'hide') layers.push(r.kind);
      if (r.kind === 'layout') return {cols:64, rows:24, pixelWidth:570, pixelHeight:480,
        preeditClip:true, nativeViewport:true};
      if (r.kind === 'preedit') {
        Object.assign(window, {imeRect:r.rect});
        return true;
      }
    }}}});
  });
  const cdp = await page.context().newCDPSession(page);
  const screen = page.locator('.xterm-screen');
  const textarea = page.locator('.xterm-helper-textarea');
  const preview = page.locator('.composition-view.active');
  const compose = (text:string) => cdp.send('Input.imeSetComposition',
    {text, selectionStart:text.length, selectionEnd:text.length});
  for (const native of [false, true]) {
    term.kind = native ? 'codex' : 'shell';
    await page.evaluate(mode => localStorage.setItem('cmux-win:renderer', mode), native ? 'windows' : 'xterm');
    await page.reload();
    await page.waitForFunction('views.get("ime")?.term.buffer.active.cursorX === 4');
    const [cols, rows] = await page.evaluate<number[]>('[views.get("ime").term.cols, views.get("ime").term.rows]');
    await waitFor(() => sizes.at(-1) === cols + 'x' + rows);
    sizes.length = 0;
    const rect = (await screen.boundingBox())!;
    const wt = page.locator('.term-view[data-renderer=windows]');
    if (native) await wt.waitFor();
    await textarea.focus();
    await compose('nihao');
    if (native) {
      await page.waitForFunction('window.imeRect || layers.includes("hide")');
      assert.deepEqual(await page.evaluate('layers'), ['layout']);
      const [x,y,w,h] = await page.evaluate<number[]>('imeRect');
      assert.ok(Math.abs(x - 4 * rect.width / cols) < 1 && y === 40 && w > 1 && h === 20);
      assert.ok(await wt.isVisible());
    }
    const initial = (await preview.boundingBox())!;
    assert.ok(Math.abs(initial.x - rect.x - 4 * rect.width / cols) < 1);
    assert.ok(Math.abs(initial.y - rect.y - 2 * rect.height / rows) < 1);
    socket.send(Buffer.from('\x1b[999;999H'));
    await page.waitForFunction('views.get("ime").term.buffer.active.cursorX === views.get("ime").term.cols - 1');
    for (const text of ['zhongwen', 'pinyin'.repeat(60)]) {
      await compose(text);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.deepEqual(await screen.boundingBox(), rect);
      assert.equal(await page.locator('.term-host').evaluate(el => el.scrollLeft), 0);
      const anchor = (await textarea.boundingBox())!;
      assert.ok(Math.abs(anchor.x - rect.x - rect.width + rect.width / cols) < 1);
      assert.ok(Math.abs(anchor.y - rect.y - rect.height + rect.height / rows) < 1);
      assert.ok(anchor.x + anchor.width <= rect.x + rect.width + 1);
      assert.ok(Math.abs(anchor.y + anchor.height - rect.y - rect.height) < 1);
      const box = (await preview.boundingBox())!;
      assert.ok(box.width > rect.width / cols && box.x >= rect.x - 1 && box.x + box.width <= rect.x + rect.width + 1);
      if (native) {
        const [x,y,w,h] = await page.evaluate<number[]>('imeRect');
        assert.equal(x + w, 570);
        assert.equal(y + h, 480);
        assert.equal(h, 20);
        assert.ok(Math.abs(w - box.width) < 1);
      }
      assert.equal(await preview.textContent(), text);
      assert.ok(await preview.evaluate(el => el.scrollWidth - el.clientWidth - el.scrollLeft <= 1));
      assert.deepEqual(inputs, []);
    }
    await cdp.send('Input.insertText', {text:'中文'});
    await preview.waitFor({state:'hidden'});
    if (native) await page.waitForFunction('window.imeRect === null');
    await waitFor(() => inputs.length > 0);
    await compose('quxiao');
    if (native) await page.waitForFunction('window.imeRect');
    await compose('');
    await preview.waitFor({state:'hidden'});
    if (native) {
      await page.waitForFunction('window.imeRect === null');
      assert.deepEqual(await page.evaluate('layers'), ['layout']);
    }
    await page.keyboard.press('x');
    await waitFor(() => inputs.at(-1) === 'x');
    assert.deepEqual(inputs.splice(0), ['中文','x']);
    assert.deepEqual(sizes, []);
    assert.deepEqual(await screen.boundingBox(), rect);
  }
  assert.deepEqual(errors, []);
});

test('Jupyter configuration tests without creating a terminal and keeps tokens separate from saved profiles', options, async t => {
  const {page, api, errors} = await desktop(t);
  const writes: {active_profile:string}[] = [];
  const probes: unknown[] = [];
  const token = 'fixture-session-only';
  const url = 'https://example.test/user/dev/';
  await page.route('**/api/jupyter/terminals', route => {
    probes.push(route.request().postDataJSON());
    return route.fulfill({json:{terminals:[{name:'42'}]}});
  });
  page.on('request', req => {
    if (req.method() === 'POST' && req.url().endsWith('/api/config')) writes.push(req.postDataJSON());
  });
  await page.click('#btn-profiles');
  await page.click('#profile-new');
  const form = page.locator('#profile-form');
  await form.getByLabel('服务器名称').fill('实验室');
  await form.getByLabel('连接类型').selectOption('jupyter');
  assert.ok(await form.getByLabel('SSH 目标').isHidden());
  const address = form.locator('[name=jupyter_url]');
  const secret = form.locator('#jupyter-token');
  assert.equal(await secret.getAttribute('type'), 'password');
  for (const invalid of ['http://example.test/', 'http://127.example.test/', url+'lab', url+'?token=invalid']) {
    await address.fill(invalid);
    await page.click('#jupyter-test');
    await page.locator('#profile-error').waitFor();
  }
  assert.deepEqual(probes, []);
  await address.fill(url.slice(0,-1));
  await secret.fill(token);
  await page.click('#jupyter-test');
  await page.locator('#jupyter-result').filter({hasText:/1/}).waitFor();
  assert.deepEqual(probes, [{jupyter_url:url, token}]);
  assert.deepEqual((await api('state')).workspaces, []);
  await page.click('#profile-save');
  const row = page.locator('#profile-list li[aria-current]').filter({hasText:'实验室'});
  await row.waitFor();
  const id = writes[0].active_profile;
  const profile = {id, name:'实验室', jupyter_url:url};
  assert.deepEqual(writes[0], {profiles:[profile], active_profile:id, jupyter_auth:{profile_id:id, token}});
  assert.equal(await secret.inputValue(), '');
  assert.ok(!await page.evaluate(s => JSON.stringify(localStorage).includes(s) || document.body.innerText.includes(s), token));
  const edit = row.getByRole('button', {name:'编辑 实验室'});
  await edit.click();
  assert.equal(await secret.inputValue(), '');
  await page.click('#jupyter-test');
  await page.locator('#jupyter-result').filter({hasText:/1/}).waitFor();
  assert.deepEqual(probes[1], {profile_id:id, jupyter_url:url});
  await page.click('#profile-save');
  await row.waitFor();
  assert.deepEqual(writes[1], {profiles:[profile], active_profile:id});
  await edit.click();
  await secret.fill('edited-token');
  await address.fill('https://other.test/');
  assert.equal(await secret.inputValue(), '');
  await page.click('#jupyter-test');
  await page.locator('#jupyter-result').filter({hasText:/1/}).waitFor();
  assert.deepEqual(probes[2], {jupyter_url:'https://other.test/'});
  await page.click('#profile-cancel');
  await edit.click();
  await page.check('#jupyter-clear');
  await page.click('#jupyter-test');
  await page.locator('#jupyter-result').filter({hasText:/1/}).waitFor();
  assert.deepEqual(probes[3], {profile_id:id, jupyter_url:url, token:''});
  await page.click('#profile-save');
  await row.waitFor();
  assert.deepEqual(writes[2], {profiles:[profile], active_profile:id, jupyter_auth:{profile_id:id, token:''}});
  assert.equal((await api('config')).config.profiles[0].jupyter_authenticated, false);
  assert.deepEqual(errors, []);
});

test('Jupyter creates new terminals by default and attaches only the chosen remote session', options, async t => {
  const {page, errors} = await desktop(t);
  const profile = {id:'lab', name:'Research', jupyter_url:'https://example.test/', jupyter_authenticated:true};
  const status = {active_profile:'lab', profiles:[{id:'default', name:'本机'}, profile]};
  const term = {id:'j', kind:'jupyter', workspace_id:'w', title:'Jupyter · Research', subtitle:'Research', alive:true, state:'idle',
    spec:{profile_id:'lab', jupyter_terminal:'42'}, preview_urls:['http://localhost:8080/']};
  const layout = {type:'leaf', id:'pane', active:0, tabs:['j']};
  const snap = {active_workspace:'w', terminals:{j:term}, notifications:[], workspaces:[{id:'w', name:'Jupyter', layout}]};
  const launches: unknown[] = [];
  const probes: unknown[] = [];
  await page.route('**/api/status', route => route.fulfill({json:status}));
  await page.route('**/api/state', route => route.fulfill({json:snap}));
  let update: (change:object) => void;
  await page.routeWebSocket('**/ws/state', ws => {
    update = change => {
      // Concurrent launch responses also refresh /api/state.
      snap.terminals.j = {...term,...change};
      ws.send(JSON.stringify({type:'terminal', terminal:snap.terminals.j}));
    };
    ws.send(JSON.stringify({type:'state',state:snap}));
  });
  await page.routeWebSocket('**/ws/terminal/j', ws => ws.send(JSON.stringify({type:'init', terminal:term})));
  await page.route('**/api/jupyter/terminals', route => {
    probes.push(route.request().postDataJSON());
    return route.fulfill({json:{terminals:[{name:'1'},{name:'42'}]}});
  });
  await page.route(/\/api\/workspaces(?:\/w\/(?:terminals|split))?$/, route => {
    launches.push(route.request().postDataJSON());
    return route.fulfill({json:{terminal:term}});
  });
  await page.evaluate("localStorage.setItem('cmux-win:language', 'en')");
  await page.reload();
  await page.waitForSelector('.tab[data-tid=j]');
  await page.waitForSelector('#btn-jupyter');
  for (const id of ['remote-cwd','btn-ssh','btn-codex','btn-shell','btn-add-shell','btn-project','btn-custom']) {
    assert.ok(await page.locator('#'+id).isHidden(), id);
  }
  assert.equal(await page.inputValue('#split-kind'), 'jupyter');
  assert.equal(await page.locator('#btn-upload').isDisabled(), true);
  assert.equal(await page.locator('#btn-browser').isDisabled(), true);
  assert.equal(await page.inputValue('#wb-host'), 'lab');
  await page.click('#studio-tools [data-tool=files]');
  assert.ok(await page.locator('#workspace-files').isHidden());
  const title = page.locator('.tab[data-tid=j] .tab-title');
  assert.equal(await title.innerText(), '#42 · Research');
  update!({title:'Training', spec:{profile_id:'lab', jupyter_terminal:'43'}});
  await title.filter({hasText:'#43 · Training'}).waitFor();
  assert.match(await page.getAttribute('.tab-close','title') || '', /disconnect/i);
  assert.equal(await page.locator('#studio-ports button').count(), 0);
  await page.evaluate('window.previews = []; workspaceBrowser.open = args => previews.push(args); openTerminalLink("j", "http://localhost:8080", false)');
  assert.deepEqual(await page.evaluate('previews'), []);
  for (const id of ['btn-jupyter','btn-add-jupyter','btn-split-row']) await page.click('#'+id);
  assert.deepEqual(probes, []);
  await page.click('#btn-jupyter-attach');
  await page.selectOption('#dialog-fields select', '42');
  await page.click('#dialog-confirm');
  await waitFor(() => launches.length === 4);
  assert.deepEqual(probes, [{profile_id:'lab'}]);
  const create = {kind:'jupyter', profile_id:'lab'};
  assert.deepEqual(launches, [create, {...create,pane_id:'pane'}, {...create,pane_id:'pane',dir:'row'}, {...create,jupyter_terminal:'42'}]);
  const state = (state:string, state_detail:string) => update({alive:false, state, state_detail});
  state('restoring','Connecting…');
  await page.locator('.connection-status').filter({hasText:'Connecting'}).waitFor();
  assert.equal(await page.locator('.connection-status button').count(), 0);
  state('failed','Server unavailable');
  await page.locator('.connection-status').filter({hasText:'Server unavailable'}).waitFor();
  await page.route('**/api/terminals/j/start', route => {
    snap.terminals.j = term;
    return route.fulfill({json:{ok:true}});
  });
  await Promise.all([page.waitForRequest('**/api/terminals/j/start'), page.getByRole('button',{name:'Reconnect'}).click()]);
  await page.locator('.connection-status').waitFor({state:'hidden'});
  state('exited','');
  assert.match(await page.innerText('.connection-status button'), /new terminal/i);
  assert.deepEqual(errors, []);
});

test('Jupyter remote HTTP requires consent for the current destination only', options, async t => {
  const {page, api, errors} = await desktop(t);
  const probes: unknown[] = [];
  await page.route('**/api/jupyter/terminals', route => {
    probes.push(route.request().postDataJSON());
    return route.fulfill({json:{terminals:[]}});
  });
  await page.click('#btn-profiles');
  await page.click('#profile-new');
  await page.fill('#profile-form [name=name]', 'Lab');
  await page.selectOption('#profile-kind', 'jupyter');
  const address = page.locator('[name=jupyter_url]');
  const allow = page.locator('#jupyter-allow-http');
  const test = page.locator('#jupyter-test');
  const url = 'http://10.0.0.8:8888/user/demo/';
  for (const safe of ['https://lab.example.org/', 'http://localhost:8888/', 'http://[::1]:8888/']) {
    await address.fill(safe);
    assert.ok(await allow.isHidden());
  }
  await address.fill(url);
  assert.ok(await allow.isVisible());
  assert.ok(!await allow.isChecked());
  assert.match(await page.innerText('#jupyter-http-warning'), /Token.*明文/);
  await test.click();
  await page.locator('#profile-error').filter({hasText:'HTTP'}).waitFor();
  await page.click('#profile-save');
  await page.locator('#profile-error').filter({hasText:'HTTP'}).waitFor();
  assert.deepEqual(probes, []);
  assert.deepEqual((await api('config')).config.profiles, []);
  await allow.check();
  await test.click();
  await page.locator('#jupyter-result').filter({hasText:'0'}).waitFor();
  assert.deepEqual(probes, [{jupyter_url:url, jupyter_allow_http:true}]);
  await page.click('#profile-save');
  const edit = page.getByRole('button', {name:'编辑 Lab'});
  await edit.waitFor();
  const profile = (await api('config')).config.profiles[0];
  assert.equal(profile.jupyter_allow_http, true);
  await page.click('#profile-new');
  await page.fill('#profile-form [name=name]', 'Other');
  await page.selectOption('#profile-kind', 'jupyter');
  await address.fill('https://other.example.org/');
  await page.click('#profile-save');
  await edit.click();
  await allow.waitFor();
  assert.ok(await allow.isChecked());
  await allow.uncheck();
  await test.click();
  await page.locator('#profile-error').filter({hasText:'HTTP'}).waitFor();
  await allow.check();
  await page.fill('#jupyter-token', 'test-only');
  await address.fill('http://other.example.org/');
  assert.ok(!await allow.isChecked());
  assert.equal(await page.inputValue('#jupyter-token'), '');
  await test.click();
  await page.locator('#profile-error').filter({hasText:'HTTP'}).waitFor();
  assert.equal(probes.length, 1);
  assert.deepEqual(errors, []);
});

test('team filters by detected CLI, scopes existing tabs and launches the selected adapters', options, async t => {
  const folder = await mkdtemp(join(tmpdir(),'cmux-team-cli-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const claude = '4fe126c3-69d5-41f0-a77c-98e023123456';
  const gemini = '239b7122-1968-4874-a32d-abcba0987654';
  const script = [
    'const prompt=require("node:fs").readFileSync(0,"utf8");',
    'const args=process.argv.slice(2);',
    'if(args.includes("-p")) {',
    '  if(!args.includes("--resume")||args[args.indexOf("--resume")+1]!=="'+claude+'") process.exit(2);',
    '  if(!prompt.includes("Gemini CLI")) process.exit(3);',
    '  const result=prompt.startsWith("Coordinate this team")?{assignments:[{worker:"W1",task:"verify"}]}:',
    '    {action:"finish",status:"done",summary:prompt.includes("proof from worker")?"verified CLI pair":"wrong result"};',
    '  console.log(JSON.stringify({type:"result",subtype:"success",is_error:false,session_id:"'+claude+'",result:JSON.stringify(result)}));',
    '} else {',
    '  if(args.includes("--resume") || !prompt.includes("verify")) process.exit(4);',
    '  console.log(JSON.stringify({session_id:"'+gemini+'",response:"proof from worker"}));',
    '}',
  ].join('\n');
  for (const [cmd,pkg,file] of [['claude','@anthropic-ai/claude-code','cli.js'],['gemini','@google/gemini-cli/bundle','gemini.js']]) {
    if (process.platform==='win32') {
      const dir=join(folder,'node_modules',pkg);
      await mkdir(dir,{recursive:true});
      await writeFile(join(folder,cmd+'.cmd'),'exit /b 1');
      await writeFile(join(dir,file),script);
    } else {
      await writeFile(join(folder,cmd),'#!/usr/bin/env node\n'+script,{mode:0o755});
    }
  }
  const agent=join(folder,'codex.cjs');
  await writeFile(agent,'process.exit(5)');
  const {page,api,errors} = await desktop(t,agent,folder);
  for(const [app,id,title] of [['claude-code',claude,'已有设计'],['gemini-cli',gemini,'已有校验']]) {
    const {terminal} = await api('workspaces',{kind:'shell',local_cwd:folder});
    await api('terminals/'+terminal.id+'/rename',{name:title});
    await api('terminals/'+terminal.id+'/agent-state',{generation:1,app,state:'done',cwd:folder,session_id:id});
  }
  await page.click('[data-tool="tasks"]');
  await page.click('[data-do="team"]');
  await page.fill('#team-goal','audit');
  const [lead,worker]=await page.locator('.team-member').all();
  await lead.locator('.team-target').selectOption('claude');
  await lead.getByRole('button',{name:'已有会话'}).click();
  const picker = lead.locator('.team-session');
  assert.doesNotMatch(await picker.textContent() ?? '',/已有校验/);
  await picker.selectOption({index:1});
  assert.match(await picker.textContent() ?? '',/已有设计/);
  await worker.locator('.team-target').selectOption('gemini');
  await worker.locator('.team-path input').fill(folder);
  await worker.getByRole('button',{name:'已有会话'}).click();
  assert.ok(await page.isDisabled('[data-do=start-team]'));
  const choices = await worker.locator('.team-session').textContent();
  assert.match(choices ?? '',/已有校验/);
  assert.doesNotMatch(choices ?? '',/已有设计/);
  await worker.getByRole('button',{name:'新会话'}).click();
  assert.equal(await worker.locator('.team-path input').inputValue(),folder);
  await page.click('[data-do=start-team]');
  await page.getByText('verified CLI pair',{exact:true}).waitFor();
  assert.deepEqual(errors,[]);
});

test('team starts with location, only offers detected CLIs locally and rejects stale sources', options, async t => {
  const {page,errors} = await desktop(t);
  const codex = {agent:'codex',name:'Codex',key:'codex',directory:''};
  const remote = {...codex,key:'remote:peer',name:'Development',remote:{profile_id:'peer',binding:['server']}};
  const kimi = {agent:'kimi',name:'Kimi Code',key:'kimi',directory:''};
  const prior = {...remote,key:'session:r',directory:'/test',existing:{workspace:'Cloud',id:'123',title:'Old project'}};
  let targets:object[]=[];
  await page.route('**/api/team',route=>route.fulfill({json:{targets,run:null}}));
  await page.click('[data-tool="tasks"]');
  await page.waitForSelector('#task-create');
  const taskBounds = await page.locator('.task-window').boundingBox();
  await page.click('[data-do="team"]');
  await page.getByText(/未检测到可协作/).waitFor();
  assert.deepEqual(await page.locator('.task-window').boundingBox(),taskBounds);
  targets=[codex,kimi,remote,prior];
  await page.click('[data-do=reload-sessions]');
  await page.fill('#team-goal','audit');
  const [lead,worker]=await page.locator('.team-member').all();
  assert.equal(await lead.locator('.team-provider select').first().inputValue(),'local');
  assert.deepEqual(await lead.locator('.team-location option').allTextContents(),['本机','Development · Codex']);
  assert.deepEqual(await lead.locator('.team-target option').allTextContents(),['Codex','Kimi Code']);
  await lead.locator('.team-target').selectOption('kimi');
  await lead.locator('.team-path input').fill('D:/local');
  await lead.locator('.team-location').selectOption('remote:peer');
  assert.equal(await lead.locator('.team-target').count(),0);
  assert.equal(await lead.locator('.team-path input').inputValue(),'');
  await lead.locator('.team-directories').selectOption('/test');
  assert.equal(await lead.locator('.team-path input').inputValue(),'/test');
  await lead.locator('.team-path input').fill('/srv/new');
  await lead.getByRole('button',{name:'已有会话'}).click();
  await lead.locator('.team-session').selectOption('session:r');
  assert.equal(await lead.locator('.team-path input').inputValue(),'/test');
  await lead.locator('.team-path input').fill('/srv/existing');
  await worker.locator('.team-target').selectOption('kimi');
  await worker.locator('.team-path input').fill('/work');
  assert.equal(await worker.locator('.team-location').inputValue(),'local');
  const start=page.locator('[data-do=start-team]');
  assert.ok(await start.isDisabled());
  for(const box of await page.locator('.team-confirm input').all()) await box.check();
  assert.ok(await start.isEnabled());
  await lead.locator('.team-path input').fill('D:relative');
  assert.equal(await page.locator('.team-confirm input:checked').count(),0);
  assert.ok(await lead.locator('.team-path [role=alert]').isVisible());
  await lead.getByRole('button',{name:'新会话'}).click();
  assert.equal(await lead.locator('.team-path input').inputValue(),'/srv/new');
  for(const width of [1050,821,670,465]){
    await page.setViewportSize({width,height:640});
    assert.ok(await lead.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'row overflow '+width);
  }
  targets=[codex,kimi,{...remote,remote:{profile_id:'peer',binding:['changed']}}];
  await page.click('[data-do=reload-sessions]');
  await lead.locator('.team-location option[value=""]').waitFor({state:'attached'});
  assert.equal(await lead.locator('.team-location').inputValue(),'');
  assert.equal(await lead.locator('.team-target').count(),0);
  assert.ok(await start.isDisabled());
  await lead.locator('.team-location').selectOption('local');
  assert.equal(await lead.locator('.team-session').count(),0);
  assert.equal(await lead.locator('.team-target').inputValue(),'codex');
  assert.equal(await page.locator('.team-confirm input:checked').count(),0);
  await lead.getByRole('button',{name:'已有会话'}).click();
  assert.doesNotMatch(await lead.innerText(),/Old project/);
  assert.equal(await lead.locator('.team-path code').textContent(),'cmux agent-hook-config codex');
  await lead.getByRole('button',{name:'新会话'}).click();
  await lead.locator('.team-path input').fill('/work');
  targets=[kimi];
  await page.click('[data-do=reload-sessions]');
  await lead.locator('.team-target option[value=""]').waitFor({state:'attached'});
  assert.equal(await lead.locator('.team-target').inputValue(),'');
  assert.ok(await start.isDisabled());
  assert.deepEqual(errors,[]);
});

test('team scopes known paths to the server and allows filling a missing directory without losing the session', options, async t => {
  const {page,errors} = await desktop(t);
  const server = (id:string,directory:string) => ({agent:'codex',name:id,key:'remote:'+id,directory,
    remote:{profile_id:id,binding:[id]}});
  const a=server('a','/project'), b=server('b','');
  const targets=[a,b,...[a,a,b].map((source,i)=>({...source,key:'session:'+i,directory:['/project','/work',''][i],
    existing:{id:'thread'+i,workspace:'Project',title:'Review'}}))];
  await page.route('**/api/team',route=>route.fulfill({json:{targets,run:null}}));
  await page.evaluate('window.cmuxDesktop={api:{choose_directory:async()=>"D:/local"}}');
  await page.click('[data-tool="tasks"]');
  await page.click('[data-do="team"]');
  await page.fill('#team-goal','audit');
  const lead=page.locator('.team-member').first();
  const directory=lead.locator('.team-path input');
  assert.deepEqual(await lead.locator('.team-directories option').allTextContents(),['已知目录','/project','/work']);
  await lead.locator('.team-location').selectOption('remote:b');
  assert.equal(await lead.locator('.team-directories, [data-do=team-browse]').count(),0);
  assert.equal(await directory.inputValue(),'');
  await directory.fill('/new');
  await lead.getByRole('button',{name:'已有会话'}).click();
  await lead.locator('.team-session').selectOption('session:2');
  assert.equal(await directory.inputValue(),'');
  assert.ok(await page.isDisabled('[data-do=start-team]'));
  await directory.fill('D:\\Work Trees\\app');
  await page.locator('.team-confirm input').check();
  const sent=page.waitForRequest(r=>r.url().endsWith('/api/team') && r.postDataJSON()?.op==='start');
  await page.click('[data-do=start-team]');
  const {lead:submitted}= (await sent).postDataJSON();
  assert.equal(submitted.sessionDirectory,'');
  assert.equal(submitted.key,'session:2');
  assert.equal(submitted.directory,'D:\\Work Trees\\app');
  assert.deepEqual(errors,[]);
});

test('existing workspace team members resume their own IDs from the first turn', options, async t => {
  const folder = await mkdtemp(join(tmpdir(),'cmux-team-resume-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const other = join(folder,'other project');
  await mkdir(other);
  const agent = join(folder,'agent.cjs');
  const lead = '79712469-a6e7-4869-813c-f74d288228ef';
  const worker = '1365dff2-9a4a-4014-8fef-61624a863d0d';
  await writeFile(agent,[
    'const prompt=require("node:fs").readFileSync(0,"utf8");',
    'const plan=prompt.startsWith("Coordinate this team"), done=prompt.startsWith("Evaluate the worker");',
    'const id=plan||done ? "'+lead+'" : "'+worker+'";',
    'if(process.cwd()!==(plan||done ? '+JSON.stringify(other)+' : '+JSON.stringify(folder)+')) process.exit(3);',
    'const at=process.argv.indexOf("resume");',
    'if(at<0 || process.argv[at+1]!==id) process.exit(2);',
    'const text=plan?JSON.stringify({assignments:[{worker:"W1",task:"review"}]}) : done ?',
    'JSON.stringify({action:"finish",status:"done",summary:prompt.includes("old worker")?"both resumed":"missing worker"}):"old worker";',
    'console.log(JSON.stringify({type:"thread.started",thread_id:id}));',
    'console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text}}));',
    'console.log(JSON.stringify({type:"turn.completed"}));',
  ].join('\n'));
  const {page,api,errors} = await desktop(t,agent);
  const shell = {kind:'shell',shell_profile:'powershell',local_cwd:folder};
  await page.evaluate('window.cmuxDesktop={api:{choose_directory:async()=>'+JSON.stringify(other)+'}}');
  const {workspace, terminal:a} = await api('workspaces',shell);
  const {terminal:b} = await api('workspaces/'+workspace.id+'/terminals',shell);
  for (const [tid,id,title] of [[a.id,lead,'设计'],[b.id,worker,'校对']]) {
    await api('terminals/'+tid+'/rename',{name:title});
    await api('terminals/'+tid+'/agent-state',{generation:1,app:'codex',state:'done',cwd:folder,session_id:id});
  }
  await page.click('[data-tool="tasks"]');
  await page.click('[data-do="team"]');
  await page.fill('#team-goal','check');
  const rows=page.locator('.team-member');
  for(const [index,title] of ['设计','校对'].entries()){
    const row=rows.nth(index);
    await row.locator('.team-target').selectOption('codex');
    await row.getByRole('button',{name:'已有会话'}).click();
    assert.ok(await page.isDisabled('[data-do=start-team]'));
    const select=row.locator('.team-session');
    if(index) assert.ok(await select.locator('option').filter({hasText:'设计'}).isDisabled());
    const option=select.locator('option').filter({hasText:title});
    await select.selectOption(await option.getAttribute('value') as string);
    assert.equal(await row.locator('.team-path input').inputValue(),folder);
    assert.ok(await row.locator('.team-path input').isEditable());
    if (!index) {
      await row.locator('[data-do=team-browse]').click();
      assert.equal(await row.locator('.team-path input').inputValue(),other);
    }
  }
  await page.click('[data-do=start-team]');
  await page.getByText('both resumed',{exact:true}).waitFor();
  assert.deepEqual(errors,[]);
});

test('session team edits both handoffs, survives closing the panel and resumes the lead', options, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'cmux-team-'));
  t.after(() => rm(folder,{recursive:true,force:true}));
  const agent = join(folder,'agent.cjs');
  await writeFile(agent,`
    const prompt = require('node:fs').readFileSync(0,'utf8');
    const planning = prompt.startsWith('Coordinate this team');
    const summary = prompt.startsWith('Evaluate the worker reports');
    const resume = process.argv.indexOf('resume');
    if (summary && (resume < 0 || process.argv[resume+1] !== 'fixture-lead' ||
        !prompt.includes('public report') || prompt.includes('private report'))) process.exit(1);
    if (!planning && !summary && !prompt.endsWith('edited assignment')) process.exit(2);
    const text = planning ? JSON.stringify({assignments:[{worker:'W1',task:'first draft'}]})
      : summary ? JSON.stringify({action:'finish',status:'done',summary:'summary OK'}) : 'private report';
    console.log(JSON.stringify({type:'thread.started',thread_id:planning||summary?'fixture-lead':'fixture-worker'}));
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text}}));
    console.log(JSON.stringify({type:'turn.completed'}));
  `);
  const {page,errors,api} = await desktop(t,agent);
  const open = async () => {
    await page.click('[data-tool="tasks"]');
    await page.click('[data-do="team"]');
  };
  await open();
  await page.getByLabel('协作目标',{exact:true}).fill('test goal');
  await page.locator('.team-settings select').first().selectOption('review');
  for (const label of ['协调者','W1']) {
    await page.getByLabel(label,{exact:true}).selectOption('codex');
    await page.getByLabel(label+' 目录',{exact:true}).fill(folder);
  }
  await page.click('[data-do="start-team"]');
  const approve = page.locator('[data-do="approve-team"]');
  await approve.filter({hasText:'确认分派'}).waitFor();
  const edit = page.locator('.team-panel textarea[aria-label="W1"]');
  assert.equal(await edit.inputValue(),'first draft');
  await edit.fill('edited assignment');
  await approve.click();
  await page.click('.task-window [data-do="close"]');
  await open();
  await approve.filter({hasText:'回传给协调者'}).waitFor();
  assert.equal(await edit.inputValue(),'private report');
  await edit.fill('public report');
  await approve.click();
  await page.locator('.team-report').filter({hasText:'summary OK'}).waitFor();
  await page.click('[data-do="stop-team"]');
  await page.waitForSelector('[data-do="start-team"]');
  assert.deepEqual((await api('tasks')).tasks,[]);
  assert.deepEqual(errors,[]);
});

test('long instructions leave the live assignment in view and preserve the full source across polls', options, async t=>{
  const {page,errors}=await desktop(t);
  const goal=['你是订单域核查的协调者，只负责分工和验收。','',
    '## 任务范围','',...Array.from({length:48},(_,i)=>'- 核对记录 '+i),'','<img src=x onerror="alert(1)">'].join('\n');
  const local={agent:'kimi',name:'Kimi Code',directory:'D:/project'};
  const remote={agent:'codex',name:'Server',directory:'/project',remote:{profile_id:'demo'}};
  const run={id:'demo',phase:'working',goal,lead:{target:remote},confirm:false,round:1,limit:3,roundBase:0,
    history:[],turns:[],objective:'核实基线和本轮变化',summary:'',error:'',workers:[
      {id:'W1',role:'收集',state:'running',target:local,task:'读取本机的**核查清单**',result:''},
      {id:'W2',role:'复审',state:'idle',target:remote,task:'',result:''},
    ]};
  const entries=[{id:run.id,title:goal.split('\n')[0],kind:'team',state:run.phase,agent:'Build server with a long display name · Codex'}];
  let reads=0;
  await page.route('**/api/team',route=>{
    const list=route.request().postDataJSON().op==='list';
    if (!list) reads++;
    return route.fulfill({json:list?{entries}:{run}});
  });
  await page.setViewportSize({width:2560,height:1384});
  await page.reload();
  await page.locator('.task-link').filter({hasText:'订单域核查'}).click();
  await page.locator('.focus-assignment strong').filter({hasText:'核查清单'}).waitFor();
  assert.equal(await page.innerText('.task-context strong'),'订单域核查');
  assert.equal(await page.innerText('.task-link .task-caption strong'),'订单域核查');
  assert.equal(await page.locator('.focus-assignment').count(),1);
  assert.equal(await page.locator('.member-list .member-info').count(),2);
  assert.equal(await page.innerText('.awaiting'),'等待 W1 回报');
  assert.doesNotMatch(await page.innerText('.brief-preview'),/##|核对记录/);
  const sidebar=await page.locator('#task-sessions').evaluate(el=>el.scrollWidth-el.clientWidth);
  assert.equal(sidebar,0);
  for(const selector of ['.task-transcript','.task-session-foot']) {
    const inset=await page.locator(selector).evaluate(el=>parseFloat(getComputedStyle(el).paddingLeft));
    assert.ok(inset>0 && inset<=32,selector+' inset: '+inset);
  }
  const toggle=page.locator('.brief-toggle');
  assert.equal(await toggle.getAttribute('aria-expanded'),'false');
  await toggle.click();
  await page.locator('.task-brief h2').filter({hasText:'任务范围'}).waitFor();
  assert.equal(await page.locator('.task-brief img').count(),0);
  await page.getByRole('button',{name:'查看原文'}).click();
  const before=reads;
  await waitFor(()=>reads>before);
  assert.equal(await page.locator('.task-brief .team-report').textContent(),goal);
  await toggle.click();
  await page.setViewportSize({width:790,height:720});
  await page.locator('#task-progress').waitFor({state:'hidden'});
  assert.ok(await page.locator('.focus-assignment').evaluate(el=>el.getBoundingClientRect().bottom<innerHeight));
  await page.click('[aria-controls=task-progress]');
  await page.locator('.member-list').getByText('复审').waitFor();
  assert.deepEqual(errors,[]);
});

test('autonomous team reviews a second round, resumes the worker and stops early', options, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'cmux-rounds-'));
  t.after(() => rm(folder,{recursive:true,force:true}));
  const agent = join(folder,'agent.cjs');
  await writeFile(agent,`
    const prompt = require('node:fs').readFileSync(0,'utf8');
    const planning = prompt.startsWith('Coordinate this team');
    const decision = prompt.startsWith('Evaluate the worker reports');
    const resume = process.argv.indexOf('resume');
    const id = planning || decision ? 'lead-1' : 'worker-1';
    const resumed = decision || prompt.endsWith('verify again');
    if (resumed && (resume < 0 || process.argv[resume+1] !== id)) process.exit(1);
    if (!resumed && resume >= 0) process.exit(2);
    function assign(task) {
      return JSON.stringify({action:'dispatch',objective:task,assignments:[{worker:'W1',task}]});
    }
    const text = planning ? assign('initial check') : !decision ? (resumed ? 'verified' : 'need details')
      : prompt.includes('need details') ? assign('verify again')
      : JSON.stringify({action:'finish',status:'done',summary:'verified in two rounds'});
    console.log(JSON.stringify({type:'thread.started',thread_id:id}));
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text}}));
    console.log(JSON.stringify({type:'turn.completed'}));
  `);
  const {page,errors} = await desktop(t,agent);
  await page.click('[data-tool="tasks"]');
  await page.click('[data-do="team"]');
  await page.getByLabel('协作目标',{exact:true}).fill('verify');
  for (const label of ['协调者','W1']) {
    await page.getByLabel(label,{exact:true}).selectOption('codex');
    await page.getByLabel(label+' 目录',{exact:true}).fill(folder);
  }
  assert.equal(await page.locator('.team-settings select').first().inputValue(),'auto');
  assert.ok(await page.locator('#team-advanced select').isHidden());
  assert.equal(await page.locator('#team-advanced select').inputValue(),'3');
  await page.click('.team-advanced-toggle');
  await page.locator('#team-advanced select').selectOption('4');
  assert.match(await page.locator('#team-advanced span').innerText(),/最多调用 CLI 9 次/);
  await page.click('.team-advanced-toggle');
  assert.doesNotMatch(await page.locator('.team-setup').innerText(),/最多轮次|最多调用 CLI/);
  await page.click('[data-do="start-team"]');
  await page.getByText('verified in two rounds',{exact:true}).waitFor();
  await page.locator('.team-panel [role=status]').filter({hasText:'第 2 / 4 轮'}).waitFor();
  await page.click('[aria-controls=task-progress]');
  await page.click('.team-history summary');
  await page.locator('.team-history').getByText('need details',{exact:true}).waitFor();
  assert.deepEqual(errors,[]);
});

test('xterm keeps a split Kimi reply together when it only erases lines and scrolls', options, async t => {
  const history = Array.from({length:100}, (_, i) => 'history-' + i + '\r\n').join('');
  const {page, errors, send} = await xtermOnly(t, Buffer.from(history + 'Working\r\nPROMPT'), undefined, 'conpty');
  const term = 'views.get("plain").term';
  const rows = page.locator('.xterm-rows');
  await rows.filter({hasText:'PROMPT'}).waitFor();
  // Kimi Code regular mode appends rows in one synchronized update. It
  // clears individual lines (EL), without clearing the screen or history.
  const lines = Array.from({length:80}, (_, i) => '\x1b[2Kreply-' + i + ' 中文\r\n').join('');
  send('\x1b[?2026h\x1b[1A\r' + lines);
  await page.waitForFunction(term+'.buffer.active.getLine(179)?.translateToString(true) === "reply-79 中文"');
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const partial = await rows.innerText();
  send('\x1b[2KFinished\r\n\x1b[2KPROMPT\x1b[?2026l');
  await rows.filter({hasText:'Finished'}).waitFor();
  assert.match(partial, /Working\s+PROMPT/);
  assert.doesNotMatch(partial, /reply-/);
  assert.match(await rows.innerText(), /reply-79 中文\s+Finished\s+PROMPT/);
  assert.equal(await page.evaluate(term+'.buffer.active.getLine(0).translateToString(true)'), 'history-0');
  // During an append the scrollback is still valid. A gesture made before
  // the end marker must survive the final paint as well as a tab switch.
  await page.evaluate(term+'.scrollToLine(40)');
  await page.waitForFunction('document.querySelector(".xterm-rows").innerText.startsWith("history-40")');
  await page.locator('.xterm-screen').hover();
  send('\x1b[?2026h\r' + lines);
  await page.waitForFunction(term+'.modes.synchronizedOutputMode');
  await page.mouse.wheel(0,-120);
  await page.waitForFunction(term+'.buffer.active.viewportY < 40');
  const top = await page.evaluate<number>(term+'.buffer.active.viewportY');
  assert.equal(await page.evaluate('views.get("plain").readingPosition().line'), top);
  send('PROMPT\x1b[?2026l');
  await page.waitForFunction('!'+term+'.modes.synchronizedOutputMode');
  await page.waitForFunction('document.querySelector(".xterm-rows").innerText.startsWith("history-'+top+'\\n")');
  assert.equal(await page.evaluate(term+'.buffer.active.viewportY'), top);
  assert.deepEqual(errors, []);
});

test('task sidebar switches two coordinators and a solo session independently', options, async t=>{
  const folder=await mkdtemp(join(tmpdir(),'cmux-task-sidebar-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const agent=join(folder,'codex.cjs');
  await writeFile(agent,`
    const input=require('node:fs').readFileSync(0,'utf8');
    const initial=input.startsWith('Coordinate this team');
    const resume=process.argv.indexOf('resume');
    const goal=initial ? JSON.parse(input.trim().split('\\n').at(-1)).goal : input;
    const thread=resume<0 ? require('node:crypto').randomUUID() : process.argv[resume+1];
    const text=initial ? JSON.stringify({objective:'Inspect '+goal,assignments:[{worker:'W1',task:'Check '+goal}]})
      : input.startsWith('Evaluate') ? JSON.stringify({action:'finish',status:'done',
          summary:input.includes('核对本机文档')?'**已核对文档**':'Verified'})
      : 'Result '+goal;
    console.log(JSON.stringify({type:'thread.started',thread_id:thread}));
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text}}));
    console.log(JSON.stringify({type:'turn.completed'}));
  `);
  const {page,errors}=await desktop(t,agent);
  const sidebar=page.locator('#task-sessions');
  const row=(title:string)=>sidebar.locator('.task-link').filter({hasText:title});
  const create=async (goal:string,solo=false)=>{
    await page.click('#new-task');
    await page.click('[data-do=team]');
    if (solo) await page.getByRole('button',{name:'单 Agent',exact:true}).click();
    await page.fill('#team-goal',goal);
    if (!solo) await page.locator('.team-settings select').first().selectOption('review');
    for (const name of solo?['Agent']:['协调者','W1']) {
      await page.getByLabel(name,{exact:true}).selectOption('codex');
      await page.getByLabel(name+' 目录',{exact:true}).fill(folder);
    }
    await page.click('[data-do=start-team]');
    await row(goal).waitFor();
    await page.locator('.task-session .task-question').filter({hasText:goal}).waitFor();
  };
  await page.click('#btn-shell');
  await page.waitForSelector('.ws-item.active');
  await create('审核订单');
  const edit=page.locator('.team-panel textarea[aria-label=W1]');
  await edit.fill('核对订单金额');
  await create('核对库存');
  await edit.waitFor();
  assert.equal(await edit.inputValue(),'Check 核对库存');
  await create('检查脚本',true);
  await page.getByText('Result 检查脚本',{exact:true}).waitFor();
  assert.equal(await sidebar.locator('.task-link').count(),3);
  assert.doesNotMatch(await sidebar.innerText(),/W1|Check |Worker/);
  const input=page.getByLabel('继续对话',{exact:true});
  await input.fill('再看一次');
  await row('审核订单').click();
  await edit.waitFor();
  assert.equal(await edit.inputValue(),'核对订单金额');
  await page.click('[data-do=stop-team]');
  await page.locator('.team-panel [role=status]').filter({hasText:'已停止'}).waitFor();
  await row('核对库存').click();
  await edit.waitFor();
  assert.equal(await edit.inputValue(),'Check 核对库存');
  await page.click('[data-do=approve-team]');
  await page.locator('[data-do=approve-team]').filter({hasText:'回传给协调者'}).waitFor();
  await page.click('[data-do=approve-team]');
  await page.getByText('Verified',{exact:true}).waitFor();
  assert.ok(await page.locator('.team-progress article').isHidden());
  await page.getByRole('button',{name:'继续协作',exact:true}).click();
  await page.selectOption('[aria-label=分派范围]','W1');
  const extra=page.getByLabel('补充协作要求',{exact:true});
  await extra.fill('核对本机文档');
  await row('检查脚本').click();
  await input.waitFor();
  await row('核对库存').click();
  await extra.waitFor();
  assert.equal(await extra.inputValue(),'核对本机文档');
  assert.equal(await page.inputValue('[aria-label=分派范围]'),'W1');
  await page.getByRole('button',{name:'确认派工'}).click();
  await edit.waitFor();
  assert.equal(await edit.inputValue(),'Check 核对本机文档');
  await page.click('[data-do=approve-team]');
  await page.locator('[data-do=approve-team]').filter({hasText:'回传给协调者'}).click();
  await page.locator('.task-response .markdown-body strong').filter({hasText:'已核对文档'}).waitFor();
  assert.equal(await page.getByText('Verified',{exact:true}).count(),1);
  assert.equal(await sidebar.locator('.task-link').count(),3);
  assert.equal(await page.locator('.team-history').count(),1);
  await page.setViewportSize({width:1550,height:840});
  await page.locator('#task-progress').waitFor();
  assert.equal(await page.locator('[aria-controls=task-progress]').getAttribute('aria-expanded'),'true');
  await page.click('[aria-controls=task-progress]');
  assert.ok(await page.locator('#task-progress').isHidden());
  await row('检查脚本').click();
  await input.waitFor();
  assert.equal(await input.inputValue(),'再看一次');
  await input.press('Control+Enter');
  await page.getByText('Result 再看一次',{exact:true}).waitFor();
  await page.click('.ws-item.active');
  await page.waitForSelector('#workspace-tasks',{state:'hidden'});
  assert.equal(await page.locator('#layout-root').getAttribute('inert'),null);
  await page.click('[aria-controls=task-sessions]');
  await page.reload();
  await page.waitForSelector('button[aria-controls=task-sessions][aria-expanded=false]');
  await page.click('[aria-controls=task-sessions]');
  await row('核对库存').click();
  await page.getByText('Verified',{exact:true}).waitFor();
  assert.equal(await sidebar.locator('.task-link').count(),3);
  await page.evaluate('CmuxRuntime.saveLanguage("en")');
  await page.locator('.task-context small').filter({hasText:'Coordinator'}).waitFor();
  await row('核对库存').filter({hasText:'Completed'}).waitFor();
  await page.setViewportSize({width:980,height:700});
  await page.evaluate(()=>{document.documentElement.dataset.theme='light';});
  // The inline session covers the terminal, even when a recovery prompt is underneath.
  assert.match(await page.locator('#workspace-tasks.task-session').evaluate(el=>getComputedStyle(el).backgroundColor), /^rgb\(/);
  for (const name of ['#sidebar','.task-session','.task-transcript','#task-sessions']) {
    assert.ok(await page.locator(name).evaluate(el=>el.scrollWidth<=el.clientWidth+1),name);
  }
  assert.deepEqual(errors,[]);
});
